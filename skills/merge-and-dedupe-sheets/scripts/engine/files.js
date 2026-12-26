// Writes the result as CSV, Excel, JSON or JSON Lines. Rows are written to disk piece by piece, so memory use does not
// grow with the size of the text.
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import zlib from 'node:zlib';
import { headerNames } from './xlsx.js';

const MB = 1024 * 1024;
export const FILE_FORMATS = {
    csv: { key: 'OUTPUT.csv', label: 'CSV', type: 'text/csv; charset=utf-8', maxRows: 500_000 },
    xlsx: { key: 'OUTPUT.xlsx', label: 'Excel', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', maxRows: 200_000 },
    json: { key: 'OUTPUT.json', label: 'JSON', type: 'application/json; charset=utf-8', maxRows: 500_000 },
    jsonl: { key: 'OUTPUT.jsonl', label: 'JSON Lines', type: 'application/x-ndjson; charset=utf-8', maxRows: 500_000 },
};
const MAX_SHEET_COLUMNS = 16_384;
const MAX_CELL_CHARS = 32_767;
const MAX_FLAT_COLUMNS = 2_000;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function parseFileOptions(input = {}) {
    const formats = input.outputFiles ?? [];
    if (!Array.isArray(formats) || formats.some((f) => !own(FILE_FORMATS, f))) throw new Error(`"outputFiles" must be a list with any of: ${Object.keys(FILE_FORMATS).join(', ')}.`);
    return { formats: [...new Set(formats)], rawCsv: Boolean(input.csvRawValues) };
}
export function fileLimitError(format, rows) {
    const { label, maxRows } = FILE_FORMATS[format];
    return rows > maxRows ? `The result has ${rows.toLocaleString('en-US')} rows, and an ${label} file can hold at most ${maxRows.toLocaleString('en-US')} here. Choose another file format or split the input.`.replace(/an (CSV|JSON)/, 'a $1') : null;
}
/** Largest file. It depends on the memory of the machine. */
export const maxFileBytes = () => {
    const limit = process.constrainedMemory?.();
    return Math.floor(Math.min(250 * MB, limit > 0 && limit < 2 ** 50 ? limit / 6 : 250 * MB));
};

// ---------- Columns ----------
/**
 * The top-level field names in file order. JavaScript objects list names such as "2020" first, so the order of the
 * column names in the input is used where it is known, with renamed and aligned names in their old place.
 */
export function columnOrder(inputColumns, rows, cfg = {}, aligned = {}) {
    const present = new Set();
    for (const row of rows) for (const k of Object.keys(row)) present.add(k);
    const rename = new Map(cfg.rename ?? []);
    const out = new Set(cfg.select ?? []);
    for (const c of inputColumns) {
        const name = own(aligned ?? {}, c) ? aligned[c] : c;
        const to = rename.get(name);
        if (to !== undefined && (present.has(to) || !present.has(name))) out.add(to);
        if (present.has(name) || to === undefined) out.add(name);
    }
    for (const k of present) out.add(k);
    if (rows.length) for (const k of out) if (!present.has(k)) out.delete(k);
    return [...out];
}

/** Columns for a flat table: { name, path }. Nested objects become address.city; lists stay JSON text in one cell. */
export function flatColumns(names, rows) {
    const flat = (deep) => {
        const root = new Map(names.map((k) => [k, { value: false, kids: new Map() }]));
        let count = 0;
        const visit = (map, o, depth) => {
            for (const k of Object.keys(o)) {
                let node = map.get(k);
                if (!node) { node = { value: false, kids: new Map() }; map.set(k, node); }
                const v = o[k];
                if (deep && depth < 10 && isObj(v) && Object.keys(v).length) visit(node.kids, v, depth + 1);
                else if (!node.value && (v !== null || !node.kids.size)) { node.value = true; count++; }
            }
        };
        for (const row of rows) { visit(root, row, 1); if (deep && count > MAX_FLAT_COLUMNS + names.length) return null; }
        const out = [];
        const list = (map, path) => { for (const [k, n] of map) { const p = [...path, k]; if (n.value || !n.kids.size) out.push(p); list(n.kids, p); } };
        list(root, []);
        return out;
    };
    const paths = flat(true);
    const all = paths ?? flat(false);
    const labels = headerNames(all.map((p) => p.join('.')));
    // A column that is only null next to nested values is left out by "kids" above; its cells are empty anyway.
    const parents = new Set(all.filter((p) => p.length > 1).flatMap((p) => p.slice(1).map((_, i) => JSON.stringify(p.slice(0, i + 1)))));
    return { columns: all.map((path, i) => ({ name: labels[i], path, parent: parents.has(JSON.stringify(path)) })), nested: Boolean(paths) };
}
function cellOf(row, { path, parent }) {
    let v = row;
    for (const k of path) { if (!isObj(v) || !own(v, k)) return undefined; v = v[k]; }
    // The parts of this object are in columns of their own.
    return parent && isObj(v) && Object.keys(v).length ? undefined : v;
}

// ---------- CSV ----------
const PLAIN_NUMBER = /^[-+]?(\d+|\d{1,3}(,\d{3})+)?([.,]\d+)?(e[-+]?\d+)?%?$/i;
/** Spreadsheets run text that starts with these characters as a formula. Plain numbers such as -5 are safe. */
export const isRisky = (s) => /^\s*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r]/.test(s) && !(/\d/.test(s) && PLAIN_NUMBER.test(s)) && !/^[=+\-@]+$/.test(s)
    && !/^\s*\+\d[\d\s().]*$/.test(s); // a phone number such as +1 (555) 0100. With hyphens, Excel would calculate it, so that one stays protected.
const quote = (s) => (/[",;\t\r\n|]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const plain = (v) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

async function writeCsv(put, rows, columns, { rawCsv }, notes) {
    let changed = 0;
    const cell = (v) => {
        let s = plain(v);
        if (!rawCsv && typeof v !== 'number' && isRisky(s)) { s = `'${s}`; changed++; }
        return quote(s);
    };
    // The mark at the start makes Excel read the letters as UTF-8. Programs often take it for a part of the first name.
    await put(`${rawCsv ? '' : '\ufeff'}${columns.map((c) => cell(c.name)).join(',')}\r\n`);
    for (const row of rows) {
        const line = columns.map((c) => cell(cellOf(row, c))).join(',');
        await put(`${line || '""'}\r\n`); // an empty line would be skipped by readers
    }
    if (changed) notes.push(`CSV file: ${changed} values could run as a formula in a spreadsheet and got a ' in front. Set "csvRawValues" to keep them as they are.`);
}

// ---------- JSON ----------
/** Keeps the column order of the input also for names such as "2020". */
function orderedJson(names) {
    if (!names.some((n) => /^(0|[1-9]\d*)$/.test(n))) return (row) => JSON.stringify(row);
    const rank = new Map(names.map((n, i) => [n, i]));
    return (row) => `{${Object.keys(row).sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0))
        .flatMap((k) => { const v = JSON.stringify(row[k]); return v === undefined ? [] : [`${JSON.stringify(k)}:${v}`]; }).join(',')}}`;
}

// ---------- Excel ----------
const xml = (s) => {
    if (/_x[0-9a-f]{4}_/i.test(s)) s = s.replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_');
    if (/[&<>]/.test(s)) s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b-\x1f\ufffe\uffff]/.test(s)) s = s.replace(/[\x00-\x08\x0b-\x1f\ufffe\uffff]/g, (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`);
    return s.isWellFormed?.() === false ? s.toWellFormed() : s;
};
const letters = (i) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PARTS = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${HEAD}<styleSheet xmlns="${MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
};
const DIGITS = /^-?(0|[1-9]\d*)(\.\d+)?$/;
const ID_WORD = /^(id|ids|uid|uuid|nr|no|num|number|numero|nummer|code|codes|sku|ean|gtin|upc|isbn|issn|asin|imei|barcode|phone|phones|telephone|telefon|telefono|tel|mobile|mobil|cell|fax|whatsapp|handy|zip|zipcode|postal|postcode|postalcode|plz|cap|cep|ssn|sin|nif|vat|tax|iban|bic|konto|account|invoice|order|reference|ref|serial|token|key|hash|passport|licence|license|card|pin|part|article|version|release|build|rev|revision)$/;
const idName = (name) => { const w = name.normalize('NFD').replace(/\p{M}/gu, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean); return w.some((x) => ID_WORD.test(x)) || /(phone|postcode|zipcode|telefon|nummer|number)$/.test(w.join('')); };
/**
 * Columns whose text cells hold plain numbers, as in every CSV file. Written as numbers, a spreadsheet can add them up.
 * A column stays text if its name says ID, phone or postcode, or if one value would change: 007, +1555, 1.2.3 or more than 11 digits.
 */
function numberColumns(rows, columns) {
    return columns.map((c) => {
        if (idName(c.name)) return false;
        let found = false;
        let decimals = 0;
        let small = 0; // whole numbers with fewer than 10 digits
        let thousandths = 0;
        for (const row of rows) {
            const v = cellOf(row, c);
            if (typeof v !== 'string' || !/^\s*[-+]?\d/.test(v)) continue;
            if (/^[-+]?(0\d|\d{12})|^\+|^\d+(\.\d+){2,}$|^-0(\.0+)?$/.test(v.trim()) || (DIGITS.test(v) && v.replace(/\D/g, '').length > 15)) return false;
            if (/^[-+]?[\d.]*,\d{1,2}$|\.\d{3},|^\d{1,3}(\.\d{3}){2,}$/.test(v.trim())) return false; // 1.200,50: here a point does not start the decimals
            if (!DIGITS.test(v)) continue;
            found = true;
            if (!v.includes('.')) { if (v.length < 10) small++; } else { decimals++; if (/^-?[1-9]\d{0,2}\.\d{3}$/.test(v)) thousandths++; }
        }
        // Only values such as 1.200 can be thousands, and only values such as 5550100200 can be phone numbers.
        return found && !(decimals && decimals === thousandths) && (decimals > 0 || small > 0);
    });
}
async function writeSheet(put, rows, columns, { numbers = true } = {}) {
    if (columns.length > MAX_SHEET_COLUMNS) throw new Error(`The result has ${columns.length} columns, and Excel allows ${MAX_SHEET_COLUMNS}.`);
    const refs = columns.map((_, i) => letters(i));
    const asNumber = numbers ? numberColumns(rows, columns) : [];
    const cell = (v, i, n) => {
        if (v === undefined || v === null || v === '') return '';
        const at = `<c r="${refs[i]}${n}"`;
        if (typeof v === 'boolean') return `${at} t="b"><v>${v ? 1 : 0}</v></c>`;
        // Excel keeps 15 digits, so a longer number is written as text.
        if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e15) return `${at}><v>${v}</v></c>`;
        if (n > 1 && asNumber[i] && typeof v === 'string' && DIGITS.test(v)) return `${at}><v>${v}</v></c>`;
        const s = plain(v);
        if (s.length > MAX_CELL_CHARS) throw new Error(`Row ${n - 1}, column "${columns[i].name.slice(0, 60)}" has ${s.length} characters, and an Excel cell can hold ${MAX_CELL_CHARS}. Choose CSV or JSON, or leave the column out with "dropFields".`);
        // Text cells are never run as formulas.
        return `${at} t="inlineStr"><is><t xml:space="preserve">${xml(s)}</t></is></c>`;
    };
    await put(`${HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>`);
    let n = 1;
    await put(`<row r="1">${columns.map((c, i) => cell(c.name, i, 1)).join('')}</row>`);
    for (const row of rows) { n++; await put(`<row r="${n}">${columns.map((c, i) => cell(cellOf(row, c), i, n)).join('')}</row>`); }
    await put('</sheetData></worksheet>');
}

/** A zip file written front to back; the sizes in each entry are filled in once they are known. */
class ZipFile {
    constructor(file, check) { this.file = file; this.check = check; this.at = 0; this.list = []; }

    async write(b) { await this.file.write(b, 0, b.length, this.at); this.at += b.length; this.check(this.at); }

    async add(name, fill) {
        const title = Buffer.from(name);
        const start = this.at;
        const h = Buffer.alloc(30);
        h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8); h.writeUInt16LE(0x21, 12); h.writeUInt16LE(title.length, 26);
        await this.write(Buffer.concat([h, title]));
        const from = this.at;
        const z = zlib.createDeflateRaw({ level: 6 });
        const saved = (async () => { for await (const c of z) await this.write(c); })();
        saved.catch(() => z.destroy());
        let crc = 0;
        let size = 0;
        try {
            await fill(async (b) => {
                crc = zlib.crc32(b, crc);
                size += b.length;
                if (size > 4e9) throw new Error('The sheet is too large.');
                if (!z.write(b)) await Promise.race([once(z, 'drain'), saved]);
            });
            z.end();
            await saved;
        } catch (e) { z.destroy(); await saved.catch((x) => { if (x?.tooLarge) throw x; }); throw e; }
        h.writeUInt32LE(crc, 14); h.writeUInt32LE(this.at - from, 18); h.writeUInt32LE(size, 22);
        await this.file.write(h, 0, 30, start);
        this.list.push({ h, title, start });
    }

    async end() {
        const from = this.at;
        for (const { h, title, start } of this.list) {
            const c = Buffer.alloc(46);
            c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 4, 30); c.writeUInt32LE(start, 42);
            await this.write(Buffer.concat([c, title]));
        }
        const e = Buffer.alloc(22);
        e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(this.list.length, 8); e.writeUInt16LE(this.list.length, 10);
        e.writeUInt32LE(this.at - from, 12); e.writeUInt32LE(from, 16);
        await this.write(e);
    }
}

// ---------- Main ----------
/** Collects small texts into pieces of about 256 KB before they go to "sink". */
function gather(sink) {
    let parts = [];
    let size = 0;
    const flush = async () => { if (!size) return; const b = Buffer.from(parts.join('')); parts = []; size = 0; await sink(b); };
    return { flush, put: async (s) => { parts.push(s); size += s.length; if (size > 256 * 1024) await flush(); } };
}

/** Creates a new file. It fails if the path exists, so nothing is ever overwritten. */
export async function writeFile(format, path, rows, { names, rawCsv = false, maxBytes = maxFileBytes(), numbers = true }) {
    const notes = [];
    const check = (n) => {
        if (n > maxBytes) throw Object.assign(new Error(`It would be larger than ${Math.round(maxBytes / MB)} MB, the limit for this memory size. Choose another file format, or split the input.`), { tooLarge: true });
    };
    const file = await open(path, 'wx');
    let bytes = 0;
    try {
        if (format === 'xlsx' || format === 'csv') {
            const { columns, nested } = flatColumns(names, rows);
            if (!nested) notes.push(`${FILE_FORMATS[format].label} file: nested fields would make more than ${MAX_FLAT_COLUMNS} columns, so they were written as JSON text.`);
            if (format === 'csv') {
                const g = gather(async (b) => { await file.write(b); bytes += b.length; check(bytes); });
                await writeCsv(g.put, rows, columns, { rawCsv }, notes);
                await g.flush();
            } else {
                const zip = new ZipFile(file, check);
                for (const [name, text] of Object.entries(PARTS)) await zip.add(name, (put) => put(Buffer.from(text)));
                await zip.add('xl/worksheets/sheet1.xml', async (put) => { const g = gather(put); await writeSheet(g.put, rows, columns, { numbers }); await g.flush(); });
                await zip.end();
                bytes = zip.at;
            }
        } else {
            const g = gather(async (b) => { await file.write(b); bytes += b.length; check(bytes); });
            const text = orderedJson(names);
            if (format === 'json') await g.put('[');
            let i = 0;
            for (const row of rows) await g.put(format === 'json' ? `${i++ ? ',' : ''}\n${text(row)}` : `${text(row)}\n`);
            if (format === 'json') await g.put(rows.length ? '\n]\n' : ']\n');
            await g.flush();
        }
    } finally { await file.close(); }
    return { format, path, rows: rows.length, bytes, notes };
}
