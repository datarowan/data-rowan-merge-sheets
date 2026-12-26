// Reads CSV, JSON and JSON Lines text into rows, with limits on size. No network.
import { setField } from './lib.js';
import { headerHint, headerNames, rowMaker } from './xlsx.js';

const fail = (message, extra) => Object.assign(new Error(message), extra);
const MB = 1024 * 1024;

// ---------- Parsers: async iterables of text in, rows out ----------
/** Values per line for one separator. Quotes count only at the start of a value. The last line may be cut off, so it is left out if "cut". */
function widths(sample, d, cut) {
    const out = [];
    let n = 1;
    let quoted = false;
    let start = true;
    let any = false;
    for (const c of sample) {
        if (quoted) { if (c === '"') quoted = false; continue; }
        if (c === '\n' || c === '\r') { if (any) out.push(n); n = 1; start = true; any = false; continue; }
        any ||= c.trim() !== '' || c === d;
        if (c === d) { n++; start = true; } else { if (c === '"' && start) quoted = true; start = false; }
    }
    if (any && !cut) out.push(n);
    return out;
}
const delimiterOf = (sample) => {
    let best = ['', 0];
    let quoted = false;
    let text = false; // only the header line counts: in a file with one column, a comma further down is part of a value
    const count = {};
    for (const c of sample) {
        if (c.trim()) text = true;
        if (c === '"') quoted = !quoted;
        else if (!quoted && (c === '\n' || c === '\r')) { if (text) break; } else if (!quoted && ',;\t|'.includes(c)) count[c] = (count[c] ?? 0) + 1;
    }
    for (const [d, c] of Object.entries(count)) if (c > best[1]) best = [d, c];
    if (Object.keys(count).length > 1) {
        // "Price (USD, net);Qty": the real separator gives most lines the same number of values as the first line.
        let top = -1;
        for (const [d, c] of Object.entries(count).sort((a, b) => b[1] - a[1])) {
            const [first, ...rest] = widths(sample, d, sample.length >= 4096);
            const fit = rest.length ? rest.filter((w) => w === first).length / rest.length : 0;
            if (fit > top) { top = fit; best = [d, c]; }
        }
    }
    if (best[1]) return best[0];
    // The first line has no delimiter. It is a title with a space in it above a real table, or the file has one column.
    const [title = '', ...lines] = sample.split(/[\r\n]+/).filter((l) => l.trim());
    if (sample.length >= 4096) lines.pop(); // may be cut off
    if (lines.length < 2 || !/\S\s+\S/.test(title)) return '';
    return [...',;\t|'].find((d) => lines.every((l) => l.includes(d) && !l.includes(`${d} `))) ?? '';
};
export async function* parseCsv(chunks, { headerRow = 0, info = {}, budget = null } = {}) {
    let delim = null;
    let head = '';
    let header = null;
    let cell = '';
    let record = [];
    let state = 0; // 0 start of cell, 1 plain, 2 inside quotes, 3 quote seen inside quotes
    let skipLf = false;
    let toRow = null;
    let named = 0;
    let widest = 0;
    let line = 0; // records before the column names, counted as a spreadsheet counts rows
    const finish = () => {
        record.push(cell);
        const quoted = state === 3;
        cell = '';
        state = 0;
        const r = record;
        record = [];
        if (!header && ++line < headerRow) return null;
        if (r.length === 1 && r[0].trim() === '' && !(header?.length === 1 && quoted)) {
            if (!header && line === headerRow) throw fail(`Row ${headerRow} of the file is empty, so it cannot hold the column names. Check "headerRow".`, { permanent: true });
            return null;
        }
        if (!header && r.join(delim).trim() === `sep=${delim}`) return null; // a hint line that Excel adds
        if (!header) {
            header = headerNames(r);
            toRow = rowMaker(header);
            info.columns = header;
            named = r.filter((c) => c.trim()).length;
            return null;
        }
        if (r.length > widest) widest = r.length;
        if (budget) { let n = 0; for (const c of r) if (c) n++; budget.addCells(n); }
        return toRow(r);
    };
    function* feed(text) {
        let i = 0;
        while (i < text.length) {
            const c = text[i];
            if (skipLf) { skipLf = false; if (c === '\n') { i++; continue; } }
            if (state === 2) {
                const q = text.indexOf('"', i);
                if (q < 0) { cell += text.slice(i); break; }
                cell += text.slice(i, q);
                state = 3;
                i = q + 1;
                continue;
            }
            if (state === 3 && c === '"') { cell += '"'; state = 2; i++; continue; }
            if (state === 0 && c === '"') { state = 2; i++; continue; }
            if (c === delim) { record.push(cell); cell = ''; state = 0; i++; continue; }
            if (c === '\n' || c === '\r') {
                if (c === '\r') skipLf = true;
                const row = finish();
                if (row) yield row;
                i++;
                continue;
            }
            let j = i + 1;
            while (j < text.length && text[j] !== delim && text[j] !== '\n' && text[j] !== '\r') j++;
            cell += text.slice(i, j);
            state = 1;
            i = j;
        }
    }
    const below = (text) => (headerRow > 1 ? text.split(/\r\n|\n|\r/).slice(headerRow - 1).join('\n') : text);
    for await (const t of chunks) {
        if (delim === null) {
            head += t;
            if (head.length < 4096 || (headerRow > 1 && head.length < 65536)) continue;
            delim = delimiterOf(below(head));
            yield* feed(head);
            head = '';
        } else yield* feed(t);
    }
    if (delim === null) { delim = delimiterOf(below(head)); yield* feed(head); }
    if (state === 2) throw fail('The CSV file ends inside a quoted value. It may be cut off or have a stray quote.', { permanent: true });
    if (cell || record.length || state) { const row = finish(); if (row) yield row; }
    if (header && !headerRow) info.note = headerHint(named, Math.max(widest, header.length));
    if (!header && headerRow) throw fail(`The file has fewer than ${headerRow} rows. Check "headerRow".`, { permanent: true });
}

/** Like JSON.parse, but a whole number that is too long for JavaScript becomes text with all its digits. */
const parseExact = (s) => (/\d{16}|\d{14}\.\d|e\+?\d{3}/i.test(s)
    ? JSON.parse(s, (k, v, ctx) => (typeof v === 'number' && Math.abs(v) > Number.MAX_SAFE_INTEGER && (v === Infinity || v === -Infinity || /^-?[\d.]+$/.test(ctx?.source ?? '')) ? ctx?.source ?? v : v))
    : JSON.parse(s));

export async function* parseJsonl(chunks, maxRowChars = 9 * MB) {
    let rest = '';
    let line = 0;
    const parse = (s) => {
        line++;
        if (!s.trim()) return undefined;
        try { return parseExact(s); } catch { throw fail(`Line ${line} is not valid JSON.`, { permanent: true }); }
    };
    for await (const t of chunks) {
        const parts = (rest + t).split('\n');
        rest = parts.pop();
        if (rest.length > maxRowChars) throw fail('One line is too long.', { permanent: true });
        for (const p of parts) { const v = parse(p); if (v !== undefined) yield v; }
    }
    const v = parse(rest);
    if (v !== undefined) yield v;
}

/** Streams the elements of a top-level array. An object is read whole and the list of rows in it is used. */
export async function* parseJson(chunks, { maxRowChars = 9 * MB, maxObjectChars = 50 * MB, listPath = '', info = {} } = {}) {
    let kind = null;
    let buf = '';
    let depth = 0;
    let inString = false;
    let escaped = false;
    let done = false;
    let count = 0;
    const bad = () => fail(`The file is not valid JSON (near item ${count + 1}).`, { permanent: true });
    const value = (s, last) => {
        if (!s.trim()) { if (last && count === 0) return undefined; throw bad(); }
        try { const v = parseExact(s); count++; return v; } catch { throw bad(); }
    };
    for await (let t of chunks) {
        if (!kind) {
            t = (buf + t).trimStart();
            buf = '';
            if (!t) continue;
            if (t[0] !== '[' && t[0] !== '{') throw bad();
            kind = t[0];
            if (kind === '[') t = t.slice(1);
        }
        if (kind === '{') {
            buf += t;
            if (buf.length > maxObjectChars) throw fail('A JSON file that is one large object is too big. Use a JSON list, JSONL or CSV.', { permanent: true });
            continue;
        }
        let from = 0;
        for (let i = 0; i < t.length; i++) {
            const c = t.charCodeAt(i);
            if (inString) {
                if (escaped) escaped = false;
                else if (c === 92) escaped = true;
                else if (c === 34) inString = false;
            } else if (done) { if (c > 32) throw bad(); } else if (c === 34) inString = true;
            else if (c === 123 || c === 91) depth++;
            else if (c === 125 || (c === 93 && depth > 0)) depth--;
            else if (depth === 0 && (c === 44 || c === 93)) {
                const v = value(buf + t.slice(from, i), c === 93);
                buf = '';
                from = i + 1;
                if (c === 93) done = true;
                if (v !== undefined) yield v;
            }
        }
        if (!done) buf += t.slice(from);
        if (buf.length > maxRowChars) throw fail('One item is too large.', { permanent: true });
    }
    if (kind === '{') {
        let o;
        try { o = parseExact(buf); } catch { throw fail('The file is not valid JSON. If it has one object per line, name it .jsonl.', { permanent: true }); }
        const [path, list] = findList(o, listPath);
        if (path && Object.keys(o).length > 1) info.note = `The rows were read from the list "${path}". Other parts of the file are not in the result.`;
        yield* list;
    } else if (kind === '[' && !done) throw fail('The JSON file is cut off before the end of the list.', { permanent: true });
}
/** Finds the rows in a JSON object. Returns [path, list]; the path is empty if the object itself is the only row. */
function findList(o, listPath) {
    if (listPath === '.') return ['', [o]];
    if (listPath) {
        const list = listPath.split('.').reduce((x, k) => (x !== null && typeof x === 'object' && own(x, k) ? x[k] : undefined), o);
        if (!Array.isArray(list)) throw fail(`The file has no list at "${listPath}". Top level: ${Object.keys(o).slice(0, 20).join(', ')}.`, { permanent: true });
        return [listPath, list];
    }
    const places = ['items', 'data', 'results', 'rows', 'data.items', 'data.data', 'data.results', 'data.rows', 'records', 'result.records', 'result.results'];
    if (o.type === 'FeatureCollection') places.push('features'); // GeoJSON
    if (own(o, '@odata.context')) places.push('value');
    for (const p of places) {
        const list = p.split('.').reduce((x, k) => (isObject(x) ? x[k] : undefined), o);
        if (Array.isArray(list)) return [p, list];
    }
    return ['', [o]];
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Two other shapes that public JSON APIs return: a list of lists whose first list holds the column names (US Census),
 * and [page details, [rows]] (World Bank). Everything else passes through unchanged.
 */
export async function* unwrapLists(values, info = {}) {
    const it = values[Symbol.asyncIterator]();
    const first = await it.next();
    if (first.done) return;
    const rest = { [Symbol.asyncIterator]: () => it };
    const names = first.value;
    if (Array.isArray(names) && names.length && names.every((v) => typeof v === 'string' && v.trim()) && new Set(names).size === names.length) {
        info.columns = headerNames(names);
        const toRow = rowMaker(info.columns);
        info.note = 'The file is a list of lists. The first one was used as the column names.';
        for await (const v of rest) yield Array.isArray(v) ? toRow(v) : v;
        return;
    }
    if (isObject(names)) {
        const second = await it.next();
        if (!second.done && Array.isArray(second.value) && second.value.some(isObject)) {
            const third = await it.next();
            if (third.done) {
                info.note = `The file holds page details and a list of rows. Only the rows are in the result. Page details: ${JSON.stringify(names).slice(0, 200)}`;
                yield* second.value;
                return;
            }
            yield names;
            yield second.value;
            yield third.value;
        } else {
            yield names;
            if (!second.done) yield second.value;
        }
    } else yield names;
    yield* rest;
}

// ---------- Limits ----------
export const MAX_BYTES = 300 * MB;
export class Budget {
    constructor({ maxRows, maxBytes, maxHeap = Infinity, guard = null }) { this.guard = guard; this.maxRows = maxRows; this.maxBytes = maxBytes; this.maxHeap = maxHeap; this.rows = 0; this.bytes = 0; this.cells = 0; }

    /** A filled cell takes about 40 bytes besides its text, so a file of many short values needs far more memory than its size. */
    addCells(n) {
        this.cells += n;
        if (this.bytes + this.cells * 40 > this.maxHeap) throw fail(`The input has too many cells for this memory size (more than ${this.cells.toLocaleString('en-US')}). Split the input.`, { permanent: true, limit: true });
    }

    addBytes(n) {
        this.bytes += n;
        if (this.bytes > this.maxBytes) throw fail(`The input is larger than ${Math.round(this.maxBytes / MB)} MB, ${this.maxBytes >= MAX_BYTES ? 'the limit per run. Split the input.' : 'the limit for this memory size. Split the input.'}`, { permanent: true, limit: true });
    }
}

// ---------- Text ----------
export async function* decode(bytes, charset, source) {
    let decoder;
    try { decoder = new TextDecoder(charset || 'utf-8'); } catch { decoder = new TextDecoder(); }
    // UTF-8 is checked strictly: a wrong guess would turn both "Müller" and "Möller" into "M\ufffdller" and merge them.
    // Servers often declare Western European for files that are UTF-8, so that claim is checked too.
    if (decoder.encoding === 'windows-1252') decoder = new TextDecoder();
    if (source.encoding) decoder = new TextDecoder(source.encoding);
    else if (decoder.encoding === 'utf-8' && !source.lenient) decoder = new TextDecoder('utf-8', { fatal: true });
    let sawNonAscii = false;
    const text = (chunk, more) => {
        let t;
        try { t = chunk ? decoder.decode(chunk, { stream: more }) : decoder.decode(); } catch {
            // Correct UTF-8 letters earlier in the file mean it is damaged UTF-8; otherwise it is an older Western encoding.
            throw Object.assign(fail('The text is not valid UTF-8.'), sawNonAscii || (chunk && /[^\x00-\x7f\ufeff\ufffd]/.test(new TextDecoder().decode(chunk))) ? { lenient: true } : { encoding: 'windows-1252' });
        }
        if (!sawNonAscii && /[^\x00-\x7f\ufeff]/.test(t)) sawNonAscii = true;
        return t;
    };
    let first = true;
    for await (const chunk of bytes) {
        if (first && chunk[0] === 0xff && chunk[1] === 0xfe) decoder = new TextDecoder('utf-16le');
        if (first && chunk[0] === 0xfe && chunk[1] === 0xff) decoder = new TextDecoder('utf-16be');
        // UTF-16 without its usual mark: every second byte of Latin text is zero.
        if (first && chunk.length >= 4 && chunk[0] && !chunk[1] && chunk[2] && !chunk[3]) decoder = new TextDecoder('utf-16le');
        if (first && chunk.length >= 4 && !chunk[0] && chunk[1] && !chunk[2] && chunk[3]) decoder = new TextDecoder('utf-16be');
        first = false;
        yield text(chunk, true);
    }
    yield text(null);
}
