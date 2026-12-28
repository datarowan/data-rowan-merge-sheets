// The commands of merge-sheets.mjs.
// It opens no network connection, starts no other program, and creates new files only: the input files are never changed.
import { open, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { columnOrder, writeFile } from './files.js';
import { guessType, isBlank, parseConfig, processRows, setField } from './lib.js';
import { Budget, decode, parseCsv, parseJson, parseJsonl, unwrapLists } from './text.js';
import { parseXlsx } from './xlsx.js';

const MB = 1024 * 1024;
export const LIMITS = { files: 50, bytes: 100 * MB, rows: 200_000, seconds: 90 };
const HELP = `Usage:
  node merge-sheets.mjs inspect FILE...            Show columns, row counts and sample values.
  node merge-sheets.mjs merge FILE... [options]    Preview the result. Nothing is written without --out.

Files: .xlsx, .csv, .tsv, .txt, .json, .jsonl. At most ${LIMITS.files} files, ${LIMITS.bytes / MB} MB and ${LIMITS.rows.toLocaleString('en-US')} rows together.

Finding duplicates (leave out both to only combine the files):
  --match "email"            Rows are the same if this column is the same. "company + city": both must be the same.
                             Repeat --match for another way to match: website OR email. "*" is the whole row.
  --mode normalised          exact, normalised (default: ignores case, accents, "www.", "Inc.") or fuzzy (also typing mistakes).
                             Fuzzy stops with a message if it takes more than ${LIMITS.seconds} seconds; nothing is written then.
  --threshold 0.92           For fuzzy: 0.8 (loose) to 1 (strict).
  --type "col = phone"       Say what a column holds: text, url, domain, company, email or phone. Repeatable.
  --keep first               Which row stays: first, last or mostComplete.
  --fill                     Fill blanks in the row that stays from its duplicates, and list values that disagree.

Shaping the table:
  --align                    Treat "Company Name", "company_name" and "companyName" as one column.
  --rename "old = new"       Repeatable.
  --where "rating > 4"       Keep only these rows. Repeatable; all must be true.
  --sort "city asc"          Repeatable.
  --select "col"  --drop "col"   Repeatable.
  --source-column            Add a column "source_file".

Reading:   --sheet "Name" (or "*" for all sheets of Excel files)   --header-row 3
Writing:   --out FOLDER (a new folder)   --format xlsx|csv|json|jsonl   --raw-csv`;

const FLAG_OF = { keepRowsWhere: '--where', renameColumns: '--rename', renameFields: '--rename', sortBy: '--sort', selectFields: '--select', dropFields: '--drop', dedupFields: '--match', extraRules: '--match',
    fieldTypes: '--type', matchMode: '--mode', fuzzyThreshold: '--threshold', keep: '--keep', headerRow: '--header-row', sheetName: '--sheet', csvRawValues: '--raw-csv', mergeExamples: 'riskiestMergesFirst' };
/** Messages of the engine name its settings; the person here uses options. */
const say = (s) => String(s).replace(/"(\w+)"(?=[:. ,]|$)/g, (m, k) => (Object.hasOwn(FLAG_OF, k) ? FLAG_OF[k] : m)).replace(/extraRules\[\d+\](\.\w+)?/g, '--match').replace(/fieldTypes\.(\S+)/g, '--type $1');
const usage = (m) => Object.assign(new Error(m), { usage: true });
const overLimit = (m) => Object.assign(new Error(m), { limit: true });

// ---------- Reading ----------
async function* oneChunk(b) { for (let i = 0; i < b.length; i += 65536) yield b.subarray(i, i + 65536); }

async function readRows(path, id, budget, { sheet, headerRow }) {
    const buf = await readFile(path);
    const magic = buf.length >= 4 ? buf.readUInt32BE(0) : 0;
    const ext = extname(path).toLowerCase();
    if (magic >>> 16 === 0x1f8b) throw new Error('This is a compressed .gz file. Unpack it first.');
    if (magic === 0x25504446) throw new Error('This is a PDF, not a table file.');
    const excel = magic === 0x504b0304 || magic === 0xd0cf11e0;
    if (!excel && /^\.(xlsx|xlsm|xls|ods|numbers)$/.test(ext) && buf.length) throw new Error('The content is not an Excel .xlsx workbook. Save it again as .xlsx or .csv.');
    const parse = async (how) => {
        const info = {};
        const rows = [];
        let skipped = 0;
        let position = 0;
        let source;
        if (excel) source = parseXlsx(buf, budget, { sheetName: sheet, headerRow, info });
        else {
            budget.addBytes(buf.length);
            const chunks = decode(oneChunk(buf), 'utf-8', how);
            const { value: start = '' } = await chunks.next();
            const all = async function* () { yield start; yield* chunks; };
            if (/^\s*<(!doctype|html|\?xml)/i.test(start)) throw new Error('This is a web page or XML file, not a table. Save it as .xlsx or .csv.');
            const lines = /^\s*\{[^\n]*\}\s*\n\s*\{/.test(start);
            if (/^\.(jsonl|ndjson)$/.test(ext) ? !/^\s*\[/.test(start) : ext === '.json' && lines) source = parseJsonl(all());
            else if (/^\.(json|jsonl|ndjson)$/.test(ext)) source = unwrapLists(parseJson(all(), { info }), info);
            else source = parseCsv(all(), { headerRow, info, budget });
        }
        for await (const data of source) {
            position++;
            if (data === null || typeof data !== 'object' || Array.isArray(data)) { skipped++; continue; }
            if (++budget.rows > budget.maxRows) throw overLimit(`The files hold more than ${budget.maxRows.toLocaleString('en-US')} rows.`);
            rows.push({ id: `${id}#${position}`, data });
        }
        const notes = [how.note, info.note, skipped ? `${skipped} entries were not rows and were left out.` : ''].filter(Boolean).map(say);
        const columns = info.columns ?? [...new Set(rows.flatMap((r) => Object.keys(r.data)))];
        return { rows, columns, notes, added: info.added ?? [] };
    };
    const before = [budget.bytes, budget.cells, budget.rows];
    try { return await parse({}); } catch (e) {
        if (!e.encoding && !e.lenient) throw e;
        [budget.bytes, budget.cells, budget.rows] = before;
        return parse(e.encoding ? { encoding: e.encoding, note: 'The file is not UTF-8. It was read as Windows-1252 (Western European). Check letters such as é and ü.' }
            : { lenient: true, note: 'The file has damaged UTF-8 characters. They were replaced with \ufffd.' });
    }
}

export async function load(paths, options = {}) {
    if (!paths.length) throw usage('Give at least one file.');
    if (paths.length > LIMITS.files) throw overLimit(`${paths.length} files were given. The limit is ${LIMITS.files}.`);
    let total = 0;
    for (const p of paths) {
        const s = await stat(p).catch((e) => { throw new Error(`"${p}" could not be opened (${e.code}).`); });
        if (!s.isFile()) throw new Error(`"${p}" is not a file.`);
        total += s.size;
    }
    if (total > LIMITS.bytes) throw overLimit(`The files have ${Math.ceil(total / MB)} MB together. The limit is ${LIMITS.bytes / MB} MB.`);
    // Excel files are compressed, so the unpacked size has a limit of its own.
    const budget = new Budget({ maxRows: LIMITS.rows, maxBytes: 300 * MB, maxHeap: 1500 * MB });
    const names = new Set();
    const files = [];
    for (const p of paths) {
        const base = basename(p);
        let id = base;
        for (let n = 2; names.has(id); n++) id = `${base} (${n})`;
        names.add(id);
        try { files.push({ id, path: p, ...await readRows(p, id, budget, options) }); } catch (e) { e.message = `${base}: ${e.message}`; throw e; }
    }
    return files;
}

// ---------- Commands ----------
const short = (v) => { const s = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
export function describe(files) {
    return files.map((f) => ({
        file: f.id,
        rows: f.rows.length,
        columns: f.columns.map((name) => {
            const values = [];
            let filled = 0;
            for (const { data } of f.rows) { const v = Object.hasOwn(data, name) ? data[name] : undefined; if (isBlank(v)) continue; filled++; if (values.length < 50) values.push(v); }
            return { name, filled, looksLike: guessType(name, values), samples: [...new Set(values.map(short))].slice(0, 3) };
        }),
        ...(f.notes.length ? { notes: f.notes } : {}),
    }));
}

/** "col = type" lines to an object. The last "=" counts, because a column name can hold one. */
function types(list = []) {
    const out = {};
    for (const line of list) {
        const at = line.lastIndexOf('=');
        if (at < 1) throw usage(`--type "${line}" was not understood. Write: column = phone`);
        setField(out, line.slice(0, at).trim(), line.slice(at + 1).trim().toLowerCase());
    }
    return out;
}
/** "company + city" means both columns. A column that is itself called "a + b" is found first. */
/** The column that is meant, also when only capitals differ. An exact name always wins; two possible columns are left as typed. */
const columnFor = (name, known) => {
    if (known.has(name)) return name;
    const same = [...known].filter((c) => c.trim().toLowerCase() === name.toLowerCase());
    return same.length === 1 ? same[0] : name;
};
const fieldsOf = (text, known) => {
    const whole = columnFor(text.trim(), known);
    return known.has(whole) ? [whole] : text.split(/\s\+\s/).map((s) => s.trim()).filter(Boolean).map((s) => columnFor(s, known));
};

/** Stops a run that takes too long. Looking for typing mistakes in very many similar names can take minutes. */
class Clock {
    constructor(seconds = LIMITS.seconds) { this.seconds = seconds; this.end = Date.now() + seconds * 1000; }

    checkTime() {
        if (Date.now() > this.end) throw new Error(`Comparing the rows took more than ${this.seconds} seconds, so the run was stopped. Nothing was written. Use --mode normalised, a stricter --threshold, or a second column that must also be the same, such as "name + city".`);
    }

    checkMemory() {}
}

export async function merge(files, o = {}) {
    const known = new Set(files.flatMap((f) => f.columns));
    const targets = (o.rename ?? []).map((r) => r.slice(r.indexOf('=') + 1).trim()).filter(Boolean);
    const names = new Set([...known, ...targets]);
    const [first, ...more] = (o.match ?? []).map((m) => fieldsOf(m, names));
    if ((o.match ?? []).some((m) => !m.trim())) throw usage('--match needs the name of a column.');
    const cfg = parseConfig({
        dedupFields: first, extraRules: more.map((fields) => ({ fields })), matchMode: o.mode, fuzzyThreshold: o.threshold, fieldTypes: types(o.type), keep: o.keep,
        mergeDuplicates: o.fill, alignFieldNames: o.align, renameColumns: o.rename, keepRowsWhere: o.where, sortBy: o.sort, selectFields: o.select, dropFields: o.drop, outputDuplicates: true,
    });
    cfg.addedFields = [...new Set(files.flatMap((f) => f.added))];
    const columns = [...known];
    if (o['source-column']) {
        let name = 'source_file';
        while (known.has(name)) name += '_2';
        cfg.originField = name;
        for (const f of files) for (const r of f.rows) setField(r.data, name, f.id);
        columns.push(name);
    }
    const result = await processRows(files.flatMap((f) => f.rows), cfg, null, new Clock(o.seconds));
    return { ...result, names: columnOrder(columns, result.rows, cfg, result.report.fieldNamesAligned), inputColumns: columns };
}

const MAX_SHOWN = 20;
function summary(files, { report }) {
    return {
        files: files.map((f) => ({ file: f.id, rows: f.rows.length, ...(f.notes.length ? { notes: f.notes } : {}) })),
        rowsIn: report.rowsIn, rowsRemovedByWhere: report.rowsRemovedByFilters, duplicatesRemoved: report.duplicatesRemoved, rowsOut: report.rowsOut, duplicateGroups: report.duplicateGroups,
        blanksFilled: report.fieldsFilled, ...(report.placeholdersReplaced ? { placeholdersReplaced: report.placeholdersReplaced } : {}), conflicts: report.conflicts, conflictsByColumn: report.conflictsByField,
        ...(report.fieldNamesAligned ? { columnNamesAligned: report.fieldNamesAligned } : {}),
        rules: report.rules.map((r) => ({ match: r.name, mode: r.matchMode, comparedAs: r.comparedAs, duplicatesRemoved: r.duplicatesRemoved, rowsWithoutAValue: r.rowsSkippedBecauseKeyIsEmpty, rowsLeftAloneBecauseValueIsGeneric: r.rowsLeftAloneBecauseValueIsGeneric })),
        matchesShown: `${Math.min(MAX_SHOWN, report.mergeExamples.length)} of ${report.duplicatesRemoved}${report.duplicatesRemoved > MAX_SHOWN ? '. With --out, removed-rows lists every removed row with its reason.' : ''}`,
        riskiestMergesFirst: report.mergeExamples.slice(0, MAX_SHOWN),
        warnings: report.warnings.map(say),
    };
}

/** Makes a new folder. If the name is taken, "-2", "-3" and so on is added. */
async function newFolder(wanted) {
    const path = resolve(wanted);
    for (let n = 1; n < 1000; n++) {
        const p = n === 1 ? path : `${path}-${n}`;
        try { await mkdir(p); return p; } catch (e) {
            if (e.code === 'ENOENT') throw new Error(`The folder "${dirname(path)}" does not exist.`);
            if (e.code !== 'EEXIST') throw e;
        }
    }
    throw new Error(`Choose another name than "${wanted}".`);
}

async function save(result, folder, format, rawCsv, text) {
    const written = [];
    const put = async (name, rows, names, numbers = true) => {
        const f = await writeFile(format, join(folder, `${name}.${format}`), rows, { names, rawCsv, numbers });
        written.push({ file: f.path, rows: f.rows, ...(f.notes.length ? { notes: f.notes.map(say) } : {}) });
    };
    await put('merged', result.rows, result.names);
    if (result.duplicates.length) {
        const info = ['removed_row', 'kept_row', 'why'];
        const rows = result.duplicates.map((d) => {
            const row = { removed_row: d.rowId, kept_row: d.keptRowId, why: d.reason.why ?? '' };
            for (const [k, v] of Object.entries(d.row)) setField(row, info.includes(k) ? `${k} (column)` : k, v);
            return row;
        });
        await put('removed-rows', rows, columnOrder([...info, ...result.inputColumns], rows));
    }
    if (result.conflicts.length) await put('conflicts', result.conflicts.map((c) => ({ kept_row: c.keptRowId, column: c.field, kept_value: c.keptValue, other_value: c.otherValue, other_row: c.otherRowId })), ['kept_row', 'column', 'kept_value', 'other_value', 'other_row'], false);
    if (result.replaced.length) await put('replaced-placeholders', result.replaced.map((c) => ({ kept_row: c.keptRowId, column: c.field, old_value: c.oldValue, new_value: c.newValue, new_value_from: c.otherRowId })), ['kept_row', 'column', 'old_value', 'new_value', 'new_value_from'], false);
    const report = join(folder, 'report.json');
    const file = await open(report, 'wx');
    try { await file.writeFile(`${JSON.stringify(text, null, 2)}\n`); } finally { await file.close(); }
    written.push({ file: report });
    return written;
}

const many = { type: 'string', multiple: true };
const one = { type: 'string' };
const yes = { type: 'boolean' };
const OPTIONS = { match: many, mode: one, threshold: one, type: many, keep: one, fill: yes, align: yes, rename: many, where: many, sort: many, select: many, drop: many, 'source-column': yes,
    sheet: one, 'header-row': one, out: one, format: one, 'raw-csv': yes, help: { type: 'boolean', short: 'h' } };

export async function main(argv) {
    let parsed;
    try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }); } catch (e) { throw usage(e.message); }
    const { values: o, positionals: [command, ...paths] } = parsed;
    if (o.help || !command) return HELP;
    if (!['inspect', 'merge'].includes(command)) throw usage(`Unknown command "${command}". Use inspect or merge.`);
    const headerRow = Number(o['header-row'] ?? 0);
    if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow > 1000) throw usage('--header-row must be a whole number from 1 to 1000.');
    if (o.format && !['xlsx', 'csv', 'json', 'jsonl'].includes(o.format)) throw usage('--format must be xlsx, csv, json or jsonl.');
    if (o.out !== undefined && !o.out.trim()) throw usage('--out needs the name of a new folder.');
    const files = await load(paths, { sheet: o.sheet, headerRow });
    if (command === 'inspect') return describe(files);
    const result = await merge(files, o);
    const text = summary(files, result);
    if (!o.out) return { preview: 'Nothing was written. Add --out FOLDER to save the result.', ...text };
    const folder = await newFolder(o.out);
    try {
        const format = o.format ?? (paths.some((p) => /\.xls[xm]$/i.test(p)) ? 'xlsx' : 'csv');
        return { folder, written: await save(result, folder, format, o['raw-csv'], text), ...text };
    } catch (e) {
        await rm(folder, { recursive: true, force: true }); // only the folder that this run made
        throw e;
    }
}

export async function run(argv) {
    try {
        const out = await main(argv);
        console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
    } catch (e) {
        console.error(e.limit ? `OVER LIMIT: ${say(e.message)}` : `ERROR: ${say(e.message)}`);
        if (e.usage) console.error('Run with --help to see all options.');
        process.exitCode = e.limit ? 3 : e.usage ? 2 : 1;
    }
}
