// A small reader for Excel .xlsx files: the zip container, then only the XML parts that are needed.
// No macros, formulas or external links are run or followed. Every unpacked byte counts towards the run's budget.
import zlib from 'node:zlib';
import { setField } from './lib.js';

const bad = (message) => Object.assign(new Error(message), { permanent: true });
const damaged = (what) => bad(`The Excel file is damaged (${what}).`);

// ---------- Zip ----------
/** Lists the files in a zip from its central directory. Returns Map(lower-case path -> entry). */
export function readZip(buf) {
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    if (end < 0) throw damaged('it may be cut off');
    try {
        let count = buf.readUInt16LE(end + 10);
        let at = buf.readUInt32LE(end + 16);
        if ((count === 0xffff || at === 0xffffffff) && end >= 20 && buf.readUInt32LE(end - 20) === 0x07064b50) { // zip64
            const z = Number(buf.readBigUInt64LE(end - 12));
            count = Number(buf.readBigUInt64LE(z + 32));
            at = Number(buf.readBigUInt64LE(z + 48));
        }
        const entries = new Map();
        for (let i = 0; i < count; i++) {
            if (buf.readUInt32LE(at) !== 0x02014b50) throw damaged('bad file list');
            const nameLength = buf.readUInt16LE(at + 28);
            const extraEnd = at + 46 + nameLength + buf.readUInt16LE(at + 30);
            const e = {
                flags: buf.readUInt16LE(at + 8), method: buf.readUInt16LE(at + 10), crc: buf.readUInt32LE(at + 16),
                packed: buf.readUInt32LE(at + 20), size: buf.readUInt32LE(at + 24), offset: buf.readUInt32LE(at + 42),
            };
            for (let x = at + 46 + nameLength; x + 4 <= extraEnd; x += 4 + buf.readUInt16LE(x + 2)) {
                if (buf.readUInt16LE(x) !== 1) continue;
                let p = x + 4;
                for (const k of ['size', 'packed', 'offset']) if (e[k] === 0xffffffff) { e[k] = Number(buf.readBigUInt64LE(p)); p += 8; }
            }
            const name = buf.toString('utf8', at + 46, at + 46 + nameLength).replace(/\\/g, '/').replace(/^\//, '').toLowerCase();
            entries.set(name, e);
            at = extraEnd + buf.readUInt16LE(at + 32);
        }
        return entries;
    } catch (e) {
        if (e.permanent) throw e;
        throw damaged('bad file list');
    }
}

async function* unpack(buf, e, budget) {
    if (e.flags & 1) throw bad('The Excel file is protected with a password. Save it without one.');
    if (e.method !== 0 && e.method !== 8) throw bad('The Excel file uses a compression method that is not supported.');
    if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) throw damaged('bad file entry');
    const from = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    if (from + e.packed > buf.length) throw damaged('it may be cut off');
    const packed = buf.subarray(from, from + e.packed);
    let crc = 0;
    let size = 0;
    const seen = (c) => {
        budget.addBytes(c.length); // the real unpacked size, not the size that the file claims
        size += c.length;
        if (zlib.crc32) crc = zlib.crc32(c, crc);
        return c;
    };
    if (e.method === 0) for (let i = 0; i < packed.length; i += 65536) yield seen(packed.subarray(i, i + 65536));
    else {
        const z = zlib.createInflateRaw({ chunkSize: 65536 });
        z.end(packed);
        try { for await (const c of z) yield seen(c); } catch (err) {
            if (err.permanent) throw err;
            throw damaged('it cannot be unpacked');
        }
    }
    if (size !== e.size || (zlib.crc32 && crc !== e.crc)) throw damaged('a checksum is wrong');
}

// ---------- XML ----------
const MAX_TAG = 256 * 1024;
const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decodeXml = (s) => {
    let t = s;
    if (t.includes('\r')) t = t.replace(/\r\n?/g, '\n');
    if (!t.includes('&')) return t;
    return t.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(lt|gt|amp|quot|apos));/gi, (m, hex, dec, name) => {
        if (name) return NAMED[name.toLowerCase()];
        const c = hex ? parseInt(hex, 16) : Number(dec);
        return c <= 0x10ffff ? String.fromCodePoint(c) : m;
    });
};
/** Excel writes control characters as _x000D_, and a real "_x000D_" as _x005F_x000D_. */
const cellText = (s) => (s.includes('_x') ? s.replace(/_x([0-9a-fA-F]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : s).replace(/\r\n?/g, '\n');
function attr(tag, name) {
    for (let i = tag.indexOf(name); i >= 0; i = tag.indexOf(name, i + 1)) {
        if (i > 0 && !/\s/.test(tag[i - 1])) continue;
        let p = i + name.length;
        while (/\s/.test(tag[p] ?? '')) p++;
        if (tag[p] !== '=') continue;
        do p++; while (/\s/.test(tag[p] ?? ''));
        const q = tag[p];
        const end = q === '"' || q === "'" ? tag.indexOf(q, p + 1) : -1;
        if (end > 0) return decodeXml(tag.slice(p + 1, end));
    }
    return undefined;
}

/** Feeds tags and text to the handler, chunk by chunk. No DTDs and no custom entities, so entity bombs cannot work. */
class XmlReader {
    constructor(handler) { this.h = handler; this.rest = ''; }

    write(chunk) {
        const s = this.rest + chunk;
        const { h } = this;
        let i = 0;
        while (i < s.length) {
            if (s.charCodeAt(i) !== 60) {
                let j = s.indexOf('<', i);
                if (j < 0) {
                    // The next chunk may hold the rest of an entity or of a line break.
                    j = s.length;
                    const amp = s.lastIndexOf('&');
                    if (amp >= i && j - amp < 12 && !s.includes(';', amp)) j = amp;
                    else if (s.charCodeAt(j - 1) === 13) j--;
                    if (j === i) break;
                }
                h.text(s.slice(i, j), false);
                i = j;
                continue;
            }
            const c = s.charCodeAt(i + 1);
            if (c === 33 || c === 63) { // <! or <?
                if (s.length - i < 9) break;
                const kind = c === 63 ? '?>' : s.startsWith('<!--', i) ? '-->' : s.startsWith('<![CDATA[', i) ? ']]>' : null;
                if (!kind) throw damaged('unexpected XML');
                const e = s.indexOf(kind, i + (kind === '-->' ? 4 : 2));
                if (e < 0) break;
                if (kind === ']]>') h.text(s.slice(i + 9, e), true);
                i = e + kind.length;
                continue;
            }
            let quote = 0;
            let e = i + 1;
            for (; e < s.length; e++) {
                const x = s.charCodeAt(e);
                if (quote) { if (x === quote) quote = 0; } else if (x === 34 || x === 39) quote = x;
                else if (x === 62) break;
            }
            if (e >= s.length) break;
            const closing = c === 47;
            const self = !closing && s.charCodeAt(e - 1) === 47;
            let n = closing ? i + 2 : i + 1;
            const nameStart = n;
            let colon = -1;
            for (; n < e; n++) {
                const x = s.charCodeAt(n);
                if (x <= 32 || x === 47) break;
                if (x === 58) colon = n;
            }
            const name = s.slice(colon < 0 ? nameStart : colon + 1, n);
            if (closing) h.close(name);
            else { h.open(name, n < e ? s.slice(n, e) : ''); if (self) h.close(name); }
            i = e + 1;
        }
        this.rest = i ? s.slice(i) : s;
        if (this.rest.length > MAX_TAG) throw damaged('an XML tag is too long');
    }
}
const xmlDecoder = () => new TextDecoder('utf-8', { fatal: true });
/** Reads one XML part. After each chunk, everything that the handler put in "out" is yielded. */
async function* readPart(buf, entry, budget, handler, out = []) {
    const reader = new XmlReader(handler);
    let decoder = null;
    const text = (c, options) => { try { return decoder.decode(c, options); } catch { throw damaged('unreadable text'); } };
    for await (const c of unpack(buf, entry, budget)) {
        decoder ??= c[0] === 0xff && c[1] === 0xfe ? new TextDecoder('utf-16le') : xmlDecoder();
        reader.write(text(c, { stream: true }));
        if (out.length) yield* out.splice(0);
    }
    if (decoder) reader.write(text());
    if (reader.rest) throw damaged('an XML part is cut off');
    yield* out.splice(0);
}
const nothing = { open() {}, close() {}, text() {} };
async function readAll(buf, entry, budget, handler) {
    for await (const _ of readPart(buf, entry, budget, { ...nothing, ...handler })) { /* the handler keeps what it needs */ }
}

// ---------- Dates ----------
/** What an Excel number format shows: { date, time, elapsed }, or null for a normal number. */
export function dateKind(id, code) {
    if (code === undefined) {
        if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return { date: true };
        if (id === 22) return { date: true, time: true };
        if (id === 46) return { time: true, elapsed: true };
        return (id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47 ? { time: true } : null;
    }
    // Text in quotes, escaped letters, colours, currencies and locales are not date codes.
    const bare = code.replace(/"[^"]*"|\\.|[_*]./g, '');
    const elapsed = /\[(h+|m+|s+)\]/i.test(bare);
    const f = bare.replace(/\[[^\]]*\]/g, '').split(';')[0].replace(/general/gi, '').replace(/am\/pm|a\/p/gi, 'h');
    if (elapsed) return { time: true, elapsed: true };
    if (!/[ymdhs]/i.test(f) || /[#?]/.test(f)) return null;
    const time = /[hs]/i.test(f);
    return { date: /[yd]/i.test(f) || !time, time };
}
const two = (n) => String(n).padStart(2, '0');
export function excelDate(serial, kind, date1904 = false) {
    const days = date1904 ? serial + 1462 : serial;
    if (!(serial >= 0) || days >= 2958466) return serial;
    const clock = (ms, hours) => {
        const s = Math.floor(ms / 1000);
        return `${two(hours ?? Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}${ms % 1000 ? `.${String(ms % 1000).padStart(3, '0')}` : ''}`;
    };
    const total = Math.round(serial * 86400000);
    if (kind.elapsed) return clock(total);
    if (!kind.date && total < 86400000) return clock(total);
    const ms = Math.round(days * 86400000);
    const day = Math.floor(ms / 86400000);
    if (day === 60) return serial; // 29 February 1900: Excel has this day, the calendar does not
    const date = new Date(Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * 86400000).toISOString().slice(0, 10);
    // A time that the format hides is still written, so no data is lost.
    return kind.time || ms % 86400000 ? `${date}T${clock(ms % 86400000)}` : date;
}

// ---------- Workbook ----------
const resolvePath = (base, target) => {
    const parts = target.startsWith('/') ? [] : base.split('/').slice(0, -1);
    for (const p of target.split('/')) { if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(p); }
    return parts.join('/').toLowerCase();
};
const relsOf = (path) => path.replace(/([^/]*)$/, '_rels/$1.rels');
async function readRels(buf, zip, path, budget) {
    const rels = new Map();
    const entry = zip.get(relsOf(path));
    if (entry) {
        await readAll(buf, entry, budget, { open(name, tag) {
            if (name === 'Relationship' && attr(tag, 'TargetMode') !== 'External') rels.set(attr(tag, 'Id'), { type: (attr(tag, 'Type') ?? '').split('/').pop(), path: resolvePath(path, attr(tag, 'Target') ?? '') });
        } });
    }
    return rels;
}
async function readSharedStrings(buf, entry, budget) {
    const list = [];
    let text = '';
    let on = false;
    let phonetic = false;
    await readAll(buf, entry, budget, {
        open(name) { if (name === 'si') text = ''; else if (name === 't') on = !phonetic; else if (name === 'rPh') phonetic = true; },
        close(name) {
            if (name === 't') on = false;
            else if (name === 'rPh') phonetic = false;
            else if (name === 'si') { budget.addBytes(8); list.push(cellText(text)); }
        },
        text(s, raw) { if (on) text += raw ? s : decodeXml(s); },
    });
    return list;
}
/**
 * A format of only zeros, such as 00000 or 000-00-0000, shows a postcode or ID with leading zeros. They belong to the value.
 * Returns the format as a list of "0" and the signs between them, or null for any other format.
 */
export function zeroMask(code) {
    if (!code || code.length > 100) return null;
    const out = [];
    for (const m of code.split(';')[0].matchAll(/"([^"]*)"|\\(.)|\[([^\]]*)\]|([\s\S])/gu)) {
        const [, text, escaped, bracket, c] = m;
        if (bracket !== undefined) { if (/^(\$-[\da-f]+|black|blue|cyan|green|magenta|red|white|yellow|colou?r\s?\d+)$/i.test(bracket)) continue; return null; }
        const sign = text ?? escaped;
        if (sign === undefined && (c === '0' || (c === '#' && out.includes('0')))) { out.push('0'); continue; } // in 000#, the # shows a zero too
        const s = sign ?? c;
        if (/^[-\s()/]*$/.test(s) || (sign !== undefined && /^[-\s()/.:]*$/.test(s))) out.push(...s); else return null;
    }
    return out.filter((c) => c === '0').length > 1 ? out : null;
}
export function applyMask(n, mask) {
    const width = mask.filter((c) => c === '0').length;
    const digits = String(n).padStart(width, '0');
    let at = digits.length - width; // more digits than zeros: Excel puts them at the first zero
    let first = true;
    return mask.map((c) => { if (c !== '0') return c; const d = first ? digits.slice(0, at + 1) : digits[at]; first = false; at++; return d; }).join('').trim();
}
async function readStyles(buf, entry, budget) {
    const codes = new Map();
    const ids = [];
    let inXfs = false;
    await readAll(buf, entry, budget, {
        open(name, tag) {
            if (name === 'numFmt') codes.set(Number(attr(tag, 'numFmtId')), attr(tag, 'formatCode') ?? '');
            else if (name === 'cellXfs') inXfs = true;
            else if (name === 'xf' && inXfs) ids.push(Number(attr(tag, 'numFmtId') ?? 0));
        },
        close(name) { if (name === 'cellXfs') inXfs = false; },
    });
    const kinds = new Map();
    const kindOf = (id) => { const mask = zeroMask(codes.get(id)); return mask ? { mask } : dateKind(id, codes.get(id)); };
    return ids.map((id) => { if (!kinds.has(id)) kinds.set(id, kindOf(id)); return kinds.get(id); });
}

/** Column names from the first row. Repeated names get _2, _3; empty names become column_N. */
export function headerNames(cells) {
    const seen = new Set();
    const next = new Map();
    return cells.map((h, i) => {
        const base = String(h ?? '').trim() || `column_${i + 1}`;
        let name = base;
        let k = next.get(base) ?? 2;
        while (seen.has(name)) name = `${base}_${k++}`;
        next.set(base, k);
        seen.add(name);
        return name;
    });
}

/** A file that starts with a few lines of notes gets most of its column names wrong. Says so, or returns undefined. */
export const headerHint = (named, width) => ((width > 2 && named < width / 2) || (width === 2 && named === 1)
    ? `${width - named} of ${width} columns have no name. If the column names are further down, set "headerRow" to that row.` : undefined);

/**
 * Makes rows for one table. Each row starts as a copy of an empty one: adding many fields one by one would make
 * JavaScript store the row in a slow form that takes several times the memory. Extra values are kept as column_N.
 */
export function rowMaker(header) {
    const empty = JSON.parse(`{${header.map((h) => `${JSON.stringify(h)}:""`).join(',')}}`);
    const known = new Set(header);
    const extra = (i) => { let name = `column_${i + 1}`; while (known.has(name)) name += '_2'; return name; };
    return (cells) => {
        const row = { ...empty };
        for (let i = 0; i < cells.length; i++) if (i >= header.length || (cells[i] !== '' && cells[i] !== undefined)) setField(row, header[i] ?? extra(i), cells[i] ?? '');
        return row;
    };
}

const MAX_COLUMNS = 16384;
const columnOf = (ref) => {
    let n = 0;
    for (let i = 0; i < ref.length; i++) {
        const c = ref.charCodeAt(i) & ~32;
        if (c < 65 || c > 90) break;
        n = n * 26 + c - 64;
        if (n > MAX_COLUMNS) throw damaged('a cell is outside the sheet');
    }
    return n - 1;
};

/** Yields one object per row of a sheet; the first row that is not empty holds the column names. "info.note" gets a message if needed. */
export async function* parseXlsx(buf, budget, { sheetName, headerRow: wantedRow = 0, info = {} } = {}) {
    if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0) throw bad('This is an old .xls file or an Excel file with a password. Save it as .xlsx without a password.');
    if (buf.length < 22 || buf.readUInt16BE(0) !== 0x504b) throw bad('This is not an Excel .xlsx file.');
    const zip = readZip(buf);
    let bookPath = 'xl/workbook.xml';
    for (const r of (await readRels(buf, zip, '', budget)).values()) if (r.type === 'officeDocument') bookPath = r.path;
    if (!zip.has(bookPath) || bookPath.endsWith('.bin')) throw bad('This zip file is not an Excel .xlsx workbook. Unpack other zip files first, and save .xlsb or .ods files as .xlsx.');

    const rels = await readRels(buf, zip, bookPath, budget);
    const sheets = [];
    let date1904 = false;
    await readAll(buf, zip.get(bookPath), budget, { open(name, tag) {
        if (name === 'workbookPr') date1904 = /^(1|true)$/.test(attr(tag, 'date1904') ?? '');
        if (name !== 'sheet') return;
        const rel = rels.get(attr(tag, tag.match(/\s([\w.-]+:id)\s*=/)?.[1] ?? 'r:id'));
        if (rel?.type === 'worksheet' && zip.has(rel.path)) sheets.push({ name: attr(tag, 'name') ?? '', hidden: (attr(tag, 'state') ?? 'visible') !== 'visible', path: rel.path });
    } });
    if (!sheets.length) throw bad('The Excel file has no worksheet.');
    const wanted = String(sheetName ?? '').trim();
    const visible = sheets.filter((s) => !s.hidden);
    const sheet = wanted === '*' ? sheets[0] : wanted
        ? sheets.find((s) => s.name.trim() === wanted) ?? sheets.find((s) => s.name.trim().toLowerCase() === wanted.toLowerCase())
        : sheets.find((s) => !s.hidden) ?? sheets[0];
    if (!sheet) throw bad(`The Excel file has no sheet called "${wanted}". It has: ${sheets.slice(0, 20).map((s) => `"${s.name}"`).join(', ')}.`);

    const part = (type) => [...rels.values()].find((r) => r.type === type && zip.has(r.path))?.path;
    const stringsPath = part('sharedStrings');
    const stylesPath = part('styles');
    const strings = stringsPath ? await readSharedStrings(buf, zip.get(stringsPath), budget) : [];
    const styles = stylesPath ? await readStyles(buf, zip.get(stylesPath), budget) : [];
    const context = { buf, zip, budget, strings, styles, date1904, wantedRow };
    if (wanted === '*') {
        // Every visible sheet, one after the other. "_sheet" says where a row comes from.
        const columns = new Set(['_sheet']);
        const notes = [];
        for (const s of visible.length ? visible : sheets) {
            const own = {};
            for await (const row of readSheet(s, context, own)) {
                const tagged = { _sheet: s.name };
                for (const [k, v] of Object.entries(row)) setField(tagged, k === '_sheet' ? '_sheet_2' : k, v);
                yield tagged;
            }
            for (const c of own.columns ?? []) columns.add(c === '_sheet' ? '_sheet_2' : c);
            if (own.note) notes.push(`Sheet "${s.name}": ${own.note}`);
        }
        info.columns = [...columns];
        info.added = ['_sheet'];
        if (notes.length) info.note = notes.join(' ');
        return;
    }
    yield* readSheet(sheet, context, info);
    const others = wanted ? [] : visible.filter((s) => s !== sheet);
    if (others.length) info.note = [info.note, `Only the sheet "${sheet.name}" was read. Other sheets: ${others.slice(0, 10).map((s) => `"${s.name}"`).join(', ')}${others.length > 10 ? ' and more' : ''}. Use "sheetName" to read another one, or * for all.`].filter(Boolean).join(' ');
}

async function* readSheet(sheet, { buf, zip, budget, strings, styles, date1904, wantedRow }, info) {
    const out = [];
    let header = null;
    let toRow = null;
    let cells = [];
    let filled = false;
    let column = -1;
    let type;
    let style;
    let value = '';
    let on = false;
    let phonetic = false;
    let formula = false;
    let unsaved = 0;
    let title = null;
    let titleDone = false;
    let rowNumber = 0;
    let headerRow = 0;
    let merged = 0;
    let mergedNames = 0;
    let widest = 0;
    const notes = [];
    const finishCell = () => {
        if (formula && value === '' && type !== 'str') unsaved++;
        let v;
        if (type === 's') {
            v = value.trim() === '' ? '' : strings[Number(value)];
            if (v === undefined) throw damaged('a text is missing');
            budget.addBytes(v.length); // one shared text can be used by many cells
        } else if (type === 'inlineStr' || type === 'str') v = cellText(value);
        else if (type === 'b') v = value.trim() === '' ? '' : /^\s*(1|true)\s*$/i.test(value);
        else if (type === 'e' || type === 'd') v = value;
        else if (value.trim() === '') v = '';
        else {
            const n = Number(value);
            const kind = styles[style];
            if (!Number.isFinite(n)) v = value;
            else if (Number.isInteger(n) && !Number.isSafeInteger(n) && /^\s*-?\d+\s*$/.test(value)) v = value.trim(); // as a number it would lose digits
            else if (kind?.mask) v = Number.isSafeInteger(n) && n >= 0 ? applyMask(n, kind.mask) : n;
            else v = kind ? excelDate(n, kind, date1904) : n;
        }
        if (v === '') return;
        cells[column] = v;
        filled = true;
    };
    const finishRow = () => {
        if (!filled) return; // rows that only have formatting
        const width = Math.max(header?.length ?? 0, cells.length);
        budget.addBytes(width * 4); // empty cells take memory too
        budget.addCells(cells.reduce((n) => n + 1, 0)); // skips the holes
        if (!header && wantedRow) {
            if (rowNumber < wantedRow) return;
            if (rowNumber > wantedRow) throw bad(`Row ${wantedRow} of the sheet "${sheet.name}" is empty, so it cannot hold the column names. Check "headerRow".`);
            header = headerNames(Array.from(cells));
            headerRow = rowNumber;
            return;
        }
        if (!header) {
            const list = Array.from(cells);
            const texts = list.filter((c) => c !== undefined);
            // One cell with a space in it, above a row with at least three names, is a title such as "Leads 2026".
            if (title && !(texts.length >= 3 && texts.every((c) => typeof c === 'string'))) { header = headerNames(title); title = null; } else if (!title && !titleDone && texts.length === 1 && /\S\s+\S/.test(String(texts[0]))) {
                title = list;
                titleDone = true;
                return;
            } else {
                if (title) notes.push(`The first row ("${String(title.find((c) => c !== undefined)).slice(0, 60)}") was read as a title, and the row below it as the column names.`);
                header = headerNames(list);
                headerRow = rowNumber;
                return;
            }
        }
        if (width > widest) widest = width;
        toRow ??= rowMaker(header);
        out.push(toRow(Array.from(cells)));
    };
    const handler = {
        open(name, tag) {
            if (name === 'v' || name === 't') on = !phonetic;
            else if (name === 'c') {
                const ref = attr(tag, 'r');
                column = ref ? columnOf(ref) : column + 1;
                if (column < 0 || column >= MAX_COLUMNS) throw damaged('a cell is outside the sheet');
                type = attr(tag, 't');
                style = Number(attr(tag, 's') ?? 0);
                value = '';
                formula = false;
            } else if (name === 'f') formula = true;
            else if (name === 'rPh') phonetic = true;
            else if (name === 'row') { cells = []; filled = false; column = -1; rowNumber = Number(attr(tag, 'r') ?? rowNumber + 1); }
        },
        close(name) {
            if (name === 'v' || name === 't') on = false;
            else if (name === 'c') finishCell();
            else if (name === 'row') finishRow();
            else if (name === 'rPh') phonetic = false;
            else if (name === 'sheetData') { // the rest is layout
                handler.open = (n, tag) => {
                    if (n !== 'mergeCell') return;
                    const [, from, a, to, b] = attr(tag, 'ref')?.match(/^\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/i) ?? [];
                    if (Number(b) > headerRow) merged++;
                    else if (Number(a) <= headerRow && Number(b) === headerRow && from !== to) mergedNames++;
                };
                handler.close = nothing.close;
            }
        },
        text(s, raw) { if (on) value += raw ? s : decodeXml(s); },
    };
    yield* readPart(buf, zip.get(sheet.path), budget, handler, out);
    if (unsaved) notes.unshift(`${unsaved} formula cells have no saved result and were read as empty. Open the file in Excel and save it again.`);
    if (merged && header) notes.push(`The sheet has ${merged} merged cell areas below the column names. Only the first cell of each area has the value; the others were read as empty.`);
    if (!header && wantedRow && rowNumber) throw bad(`The sheet "${sheet.name}" has no row ${wantedRow} with column names. Check "headerRow".`);
    const hint = header && !wantedRow ? headerHint(header.filter((h, i) => h !== `column_${i + 1}`).length, Math.max(widest, header.length)) : undefined;
    if (hint) notes.push(hint);
    if (mergedNames && !hint && (widest > header.length || header.some((h, i) => h === `column_${i + 1}`))) notes.push('The column names have merged cells. The first column of each merged area has the name; the others are called column_N, where N is the position.');
    if (header) info.columns = header;
    if (notes.length) info.note = notes.join(' ');
}
