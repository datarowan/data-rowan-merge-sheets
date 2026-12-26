// Pure logic: normalising, matching, merging, cleaning. No network and no user code.
// "history" and "filterOnly" are options of the engine that this plugin does not use.
import { createHash } from 'node:crypto';
import { NameGroups, compareNames, isPlatform, judge, looksLikeOtherPerson, namesOf, oldNamesOf } from './generic.js';
import { parseFilterLines, parseRenameLines } from './lines.js';

// ---------- Field access ----------
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** "a.b" reads a key literally called "a.b" first, then b inside a. */
export function getField(row, field) {
    if (own(row, field)) return row[field];
    if (!field.includes('.')) return undefined;
    let cur = row;
    for (const part of field.split('.')) {
        if (cur === null || typeof cur !== 'object' || !own(cur, part)) return undefined;
        cur = cur[part];
    }
    return cur;
}
export function setField(row, field, value) {
    // Plain assignment to "__proto__" would change the prototype instead of adding a column.
    if (field === '__proto__') Object.defineProperty(row, field, { value, enumerable: true, configurable: true, writable: true });
    else row[field] = value;
}
export function deleteField(row, field) {
    if (own(row, field)) { delete row[field]; return; }
    const parts = field.split('.');
    const last = parts.pop();
    let cur = row;
    for (const part of parts) {
        if (cur === null || typeof cur !== 'object' || !own(cur, part)) return;
        cur = cur[part];
    }
    if (isObj(cur)) delete cur[last];
}
export const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
    || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0);

/** "NA" is Namibia in a column of countries or codes. Postcodes and the like are no such codes. */
const codeField = (f) => typeof f === 'string' && /(^|[^a-z])(country|countries|land|pays|pais|paese|nation|nationality|iso|iso2|code|codes|symbol|ticker)([^a-z]|$)|(country|iso|currency|language|region|state)code|landcode|landerkurzel|codepays/.test(fold(f.replace(/([a-z])([A-Z])/g, '$1 $2')))
    && !/zip|post|plz|phone|tel|area|dial/i.test(f);
const codes = new Map();
const isCodeField = (f) => { let k = codes.get(f); if (k === undefined) { k = codeField(f); if (codes.size < 10_000) codes.set(f, k); } return k; };
const isPlaceholder = (v, field) => typeof v === 'string' && v.length < 16 && PLACEHOLDER.has(fold(v)) && !(/^\s*(NA|na|Na)\s*$/.test(v) && isCodeField(field));
/** Blank, or a stand-in for blank such as "N/A". */
const isMissing = (v, field) => isBlank(v) || isPlaceholder(v, field);

export function stableString(v) {
    if (v === null || v === undefined) return '';
    if (typeof v !== 'object') return String(v);
    const sort = (x) => {
        if (Array.isArray(x)) return x.map(sort);
        if (!isObj(x)) return x;
        return Object.keys(x).sort().map((k) => [k, sort(x[k])]);
    };
    return JSON.stringify(sort(v));
}

// ---------- Normalising ----------
const LETTERS = { ß: 'ss', ø: 'o', ł: 'l', æ: 'ae', œ: 'oe', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };
/** Case, accents on Latin letters, and whitespace. Punctuation stays, so "C++" and "C#" differ. */
export function fold(v) {
    let s = stableString(v).normalize('NFKC').toLowerCase();
    if (/[^\x00-\x7f]/.test(s)) {
        s = s.replace(/[\u200b-\u200d\ufeff\u00ad\ufe0e\ufe0f]/g, '').normalize('NFD')
            .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1').normalize('NFC')
            .replace(/[ßøłæœđðþı]/g, (c) => LETTERS[c]).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015]/g, '-');
    }
    return s.replace(/\s+/g, ' ').trim();
}

const TRACKING = /^(utm_.*|hsa_.*|_hs.*|pk_(?:campaign|kwd|keyword|source|medium|content|cid|cpn|vid)|mtm_.*|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|msclkid|yclid|ttclid|twclid|li_fat_id|igshid|igsh|mc_cid|mc_eid|mkt_tok|_ga|_gl|srsltid|vero_id|epik|s_cid)$/i;
// "%7E" and "~" are the same address. Reserved characters such as %2F stay encoded, because they can change the meaning.
const samePath = (p) => p.replace(/%[0-9a-f]{2}/gi, (m) => { const c = String.fromCharCode(parseInt(m.slice(1), 16)); return /[\w.~-]/.test(c) ? c : m.toUpperCase(); });
export function normalizeUrl(v) {
    const raw = stableString(v).trim();
    if (!raw) return '';
    if (/\s/.test(raw)) return fold(raw);
    if (/^(mailto:)?[^\s@/]+@[^\s@/]+$/i.test(raw)) return normalizeEmail(raw); // an address, not the site after the @
    let u;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/\//, '')}`); } catch { return fold(raw); }
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return fold(raw);
    const host = u.hostname.replace(/^www\./, '').replace(/\.$/, '');
    const params = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const query = params.length ? `?${new URLSearchParams(params)}` : '';
    const [, hashKey] = u.hash.match(/^#([\w.-]+)=/) ?? [];
    const hash = /^#[!/]/.test(u.hash) || (hashKey && !TRACKING.test(hashKey)) ? u.hash : ''; // "#/page" and "#id=5" are real addresses in single-page apps
    return `${host}${u.port ? `:${u.port}` : ''}${samePath(u.pathname).replace(/\/+$/, '')}${query}${hash}`;
}
export function normalizeDomain(v) {
    const n = normalizeUrl(v);
    // On a shared platform the site is the page: facebook.com/a is not facebook.com/b.
    return /\s/.test(n) || isPlatform(n) ? n : n.split(/[/?#]/)[0];
}

const SUFFIX = new Set(('inc incorporated llc llp lp ltd limited corp corporation co company plc gmbh mbh ag kg kgaa ug ohg evlegal bv nv sa sas sarl srl spalegal sl slu '
    + 'ab as asa oy oyj aps pty pte pvt private sro spzoo kft kk').split(' '));
export function normalizeCompany(v) {
    // "S.p.A." and "SpA" are Italian legal endings, but "Serenity Spa" is a name. "e.V." is a German one, but "Volt EV" is a name.
    const full = fold(stableString(v).replace(/\b[Ss]\. ?[Pp]\. ?[Aa]\b\.?|\bSpA\b/g, 'spalegal')
        .replace(/\be\. ?V\b\.?|\beV\b/g, 'evlegal'))
        .replace(/\bsp\.? ?z ?o\.? ?o\b\.?/g, 'spzoo')
        .replace(/\b(?:\p{L}\.){2,}(?:\p{L}\b)?|\b(?:\p{L}\.)+\p{L}\b/gu, (m) => m.replace(/\./g, ''))
        .replace(/\ba\/s\b/g, 'as').replace(/&/g, ' and ').replace(/['`]/g, '')
        .replace(/[^\p{L}\p{N}\p{M}+#]+/gu, ' ').trim();
    const t = full.split(' ');
    while (t.length > 1 && (SUFFIX.has(t.at(-1)) || (t.at(-1) === 'and' && t.length > 2))) t.pop();
    if (t.length === 1 && ['the', 'and'].includes(t[0])) return full;
    return t.join(' ');
}
/** Accents stay: they make another address. */
export const normalizeEmail = (v) => stableString(v).normalize('NFKC').toLowerCase().replace(/[\u200b-\u200d\ufeff\u00ad]/g, '').replace(/\s+/g, ' ').trim().replace(/^mailto:/, '');
export function normalizePhone(v) {
    const full = stableString(v).trim().replace(/^(?:tel|phone|ph|mob|mobile|fax|[tmpfcw])\s*[:.]\s*/i, '');
    // The extension is kept apart from the number, so "0123 x4" is not "01234".
    const [, s, ext] = full.match(/^(.*?\d.*?)\s*(?:extension|ext|x|#)\s*[.:]?\s*(\d{1,6})$/i) ?? [null, full, ''];
    const digits = s.replace(/^\s*(\+|00)([^(]*)\(0\)/, '$1$2').replace(/\D/g, ''); // +44 (0)20 is +44 20
    if (/^(\d)\1*$/.test(digits) && !/[a-z]/i.test(s)) return ''; // 000-000-0000 stands for "no number"
    if (digits.length < 6 || /\p{L}/u.test(s)) return fold(full);
    return (s.startsWith('+') ? `+${digits}` : digits.startsWith('00') ? `+${digits.slice(2)}` : digits) + (ext ? `x${ext}` : '');
}
export const FIELD_TYPES = { text: fold, url: normalizeUrl, domain: normalizeDomain, company: normalizeCompany, email: normalizeEmail, phone: normalizePhone };

const PLACEHOLDER = new Set(['n/a', 'na', '-', '--', 'null', 'undefined', 'none', 'nan', 'unknown', 'tbd', '?', '.', 'not available', '#n/a',
    'n.a.', 'n.a', 'n/d', 'nil', '---', '(blank)', 'not applicable', 'not provided', 'not specified', 'no email', 'no phone', 'no website', '#ref!', '#value!', '#name?', '#div/0!', '#null!', '#num!',
    // Web addresses that nobody finished typing.
    'http://', 'https://', 'http:', 'https:', 'http', 'https', 'www', 'www.', 'http://www.', 'https://www.', 'http://www', 'https://www']);

/** "1.41556E+10": a spreadsheet replaced the last digits of a long number. */
const shortened = (v) => { const m = v.length < 30 && v.match(/^\s*[-+]?\d(?:[.,](\d+))?e\+(\d+)\s*$/i); return Boolean(m) && Number(m[2]) > (m[1]?.length ?? 0); };
/** IDs such as "0015g00000AbCdE" can differ only in case. "AB-0077" and "ab-0077" are still the same. */
const caseMatters = (field, v) => typeof v === 'string' && (/(^|[^a-z])(id|key|token|hash)$/i.test(field) || /[a-z](Id|ID|Key|Token|Hash)$/.test(field))
    && /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[\w-]{8,}$/.test(v.trim());

/** A whole number that is too long for JavaScript: its last digits were lost before this code saw it, so two IDs can look the same. */
const lostDigits = (v) => (typeof v === 'string' ? shortened(v) : typeof v === 'number' ? Number.isInteger(v) && !Number.isSafeInteger(v) : v !== null && typeof v === 'object' && Object.values(v).some(lostDigits));


export function guessType(field, samples = []) {
    const last = field.split('.').pop();
    const f = last.replace(/[^a-z]/gi, '').toLowerCase();
    // "companyPhone", "mobile_phone_2" and "phoneNumber" all end in the word "phone" once the filler words are gone.
    const w = last.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
    while (w.length > 1 && /^(address|addresses|number|numbers|no|unformatted|formatted|raw|primary|main)$/.test(w.at(-1))) w.pop();
    if (/e?mails?$/.test(w.at(-1) ?? '') || /emails?(address(es)?)?$/.test(f)) return 'email';
    if (/^(tele|mobile|cell)?phones?$|^(tel|mobile|cell|fax|whatsapp)$/.test(w.at(-1) ?? '') || /^(phone|telephone|tel|mobile)(number|unformatted)?$/.test(f)) return 'phone';
    if (/^domain(name)?$/.test(f)) return 'domain';
    if (/(url|website|homepage|link|href)s?$/.test(f)) return 'url';
    if (/^(company|organi[sz]ation|employer|business|firm)(name)?$/.test(f)) return 'company';
    const s = samples.filter((v) => !isBlank(v));
    const mostly = (re) => s.length > 0 && s.filter((v) => typeof v === 'string' && re.test(v.trim())).length / s.length > 0.8;
    if (mostly(/^https?:\/\/\S+$/i)) return 'url';
    if (mostly(/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/)) return 'email';
    if (mostly(/^(\+\d|\(\d{2,4}\)\s?\d)[\d\s().-]{5,18}$/)) return 'phone';
    return 'text';
}

// ---------- Fuzzy similarity ----------
let rowA = new Uint16Array(512);
let rowB = new Uint16Array(512);
/** Levenshtein distance, or max + 1 as soon as it must exceed max. */
export function boundedDistance(a, b, max) {
    if (a === b) return 0;
    let la = a.length;
    let lb = b.length;
    if (Math.abs(la - lb) > max) return max + 1;
    let s = 0;
    while (s < la && s < lb && a.charCodeAt(s) === b.charCodeAt(s)) s++;
    while (la > s && lb > s && a.charCodeAt(la - 1) === b.charCodeAt(lb - 1)) { la--; lb--; }
    const n = la - s;
    const m = lb - s;
    if (!n || !m) return Math.min(max + 1, n + m);
    if (m + 1 > rowA.length) { rowA = new Uint16Array(m + 1); rowB = new Uint16Array(m + 1); }
    let prev = rowA;
    let cur = rowB;
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
        const c = a.charCodeAt(s + i - 1);
        cur[0] = i;
        let best = i;
        for (let j = 1; j <= m; j++) {
            const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (c === b.charCodeAt(s + j - 1) ? 0 : 1));
            cur[j] = v;
            if (v < best) best = v;
        }
        if (best > max) return max + 1;
        [prev, cur] = [cur, prev];
    }
    return Math.min(max + 1, prev[m]);
}

export const MAX_FUZZY_CHARS = 200;
const words = (s) => s.replace(/[^\p{L}\p{N}\p{M}+#]+/gu, ' ').trim().split(' ').filter(Boolean);
const numbersOf = (s) => (s.match(/(?<![\p{L}\p{N}])-\p{N}+|\p{N}+/gu) ?? []).join(','); // keeps the sign: -5 is not 5
const DIRECTION = new Set(['to', 'from', 'vs', 'versus', 'over', 'into']);
const MIN_WORD_SCORE = 0.8;
// In these scripts one character is a syllable or a word, so another character is another name.
const SYLLABIC = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
/** Francisco and Francisca, Daniel and Daniela are different people. */
const ending = (w) => w.replace(/[aeoаеоя]$/, '');
const signs = (s) => (s.match(/[%$€£¥₹<>=°]|(?![©®™\d#*])\p{Extended_Pictographic}/gu) ?? []).sort().join('');
/** Is one word a typo of the other? The first letter must agree: Boston/Houston and Eastern/Western are different words. */
function isTypo(x, y) {
    if (x === y) return true;
    if (SYLLABIC.test(x + y) || ending(x) === ending(y)) return false;
    if (x[0] !== y[0] || /\p{N}/u.test(x + y)) return false; // a code such as AB12S is not a word
    // A changed short word is usually a different name: Joan/John, East/West.
    if (Math.min(x.length, y.length) <= 4) return false;
    const long = Math.max(x.length, y.length);
    const d = boundedDistance(x, y, long);
    if (1 - d / long >= MIN_WORD_SCORE) return true;
    if (d !== 2 || x.length !== y.length) return false;
    let i = 0;
    while (x[i] === y[i]) i++;
    return x[i] === y[i + 1] && x[i + 1] === y[i] && x.slice(i + 2) === y.slice(i + 2); // two swapped letters
}

/** Takes two normalised strings. Returns 0 to 1; 0 when a safety guard says these are different things. */
export function similarity(a, b, threshold = 0) {
    if (a === b) return 1;
    if (a.length > MAX_FUZZY_CHARS || b.length > MAX_FUZZY_CHARS) return 0;
    if (numbersOf(a) !== numbersOf(b)) return 0; // "Store 12" is not "Store 13"
    if (signs(a) !== signs(b)) return 0; // 10% is not $10
    const ta = words(a);
    const tb = words(b);
    const ca = ta.join('');
    const cb = tb.join('');
    if (!ca || !cb) return 0;
    if (ca === cb) return 1;
    if (ta.length === tb.length && [...ta].sort().join(' ') === [...tb].sort().join(' ')) return ta.some((w) => DIRECTION.has(w)) ? 0 : 0.99;
    if (ca[0] !== cb[0] || a.includes('@') || b.includes('@')) return 0;
    const len = Math.max(ca.length, cb.length);
    const max = Math.floor((1 - threshold) * len + 1e-9);
    const d = boundedDistance(ca, cb, max);
    if (d > max) return 0;
    if (ta.length === tb.length) {
        for (let i = 0; i < ta.length; i++) if (!isTypo(ta[i], tb[i])) return 0;
    } else {
        if (SYLLABIC.test(ca + cb)) return 0;
        const [small, big] = ta.length < tb.length ? [ta, new Set(tb)] : [tb, new Set(ta)];
        if (d > 1 || small.every((w) => big.has(w)) || [...ta, ...tb].some((w) => /\p{N}/u.test(w) && !(ta.includes(w) && tb.includes(w)))) return 0; // a whole extra word, not a typo
    }
    return 1 - d / len;
}

/**
 * Finds every indexed text within the threshold without comparing all pairs. If two texts are within k edits, then
 * one of k + 1 slices of the first appears unchanged, near the same place, in the second (the Pass-Join method).
 */
class FuzzyIndex {
    constructor(threshold, maxCandidates) {
        this.t = threshold;
        this.maxCandidates = maxCandidates;
        this.slices = new Map();
        this.sorted = new Map();
        this.lengths = new Map(); // group -> set of lengths, to skip lengths that hold nothing
        this.comparisons = 0;
        this.capped = 0;
    }

    static prepare(text, equalKey) {
        const w = words(text);
        const compact = w.join('');
        const base = `${equalKey}\u0001${numbersOf(text)}`;
        // Only texts with the same first letter can be typos of each other, so they are searched separately.
        return { text, compact, group: `${base}\u0001${compact[0] ?? ''}`, sorted: `${base}\u0001${[...w].sort().join(' ')}` };
    }

    #segments(L) {
        const n = Math.min(L, Math.floor(((1 - this.t) * L) / this.t + 1e-9) + 1);
        const out = [];
        for (let i = 0; i < n; i++) out.push([Math.floor((i * L) / n), Math.floor(((i + 1) * L) / n)]);
        return out;
    }

    add(p, id) {
        const L = p.compact.length;
        if (!L || p.text.length > MAX_FUZZY_CHARS) return;
        if (!this.lengths.has(p.group)) this.lengths.set(p.group, new Set());
        this.lengths.get(p.group).add(L);
        const same = this.sorted.get(p.sorted);
        if (same) same.push(id); else this.sorted.set(p.sorted, [id]);
        this.#segments(L).forEach(([s, e], i) => {
            const k = `${p.group}\u0001${L}:${i}:${p.compact.slice(s, e)}`;
            const list = this.slices.get(k);
            if (list) list.push(id); else this.slices.set(k, [id]);
        });
    }

    find(p, score) {
        const l = p.compact.length;
        const lengths = this.lengths.get(p.group);
        if (!l || p.text.length > MAX_FUZZY_CHARS) return null;
        const seen = new Set();
        let best = null;
        const consider = (id) => {
            if (seen.has(id)) return;
            seen.add(id);
            this.comparisons++;
            const s = score(id);
            if (s >= this.t && (!best || s > best.score || (s === best.score && id < best.id))) best = { id, score: s };
        };
        for (const id of this.sorted.get(p.sorted) ?? []) {
            if (seen.size >= this.maxCandidates) { this.capped++; return best; }
            consider(id);
        }
        if (!lengths) return best;
        for (let L = Math.ceil(l * this.t - 1e-9); L <= Math.floor(l / this.t + 1e-9); L++) {
            if (!lengths.has(L)) continue;
            const k = Math.floor((1 - this.t) * Math.max(l, L) + 1e-9);
            const segs = this.#segments(L);
            for (let i = 0; i < segs.length; i++) {
                const [s, e] = segs[i];
                const size = e - s;
                for (let pos = Math.max(0, s - k); pos <= Math.min(l - size, s + k); pos++) {
                    const list = this.slices.get(`${p.group}\u0001${L}:${i}:${p.compact.slice(pos, pos + size)}`);
                    if (!list) continue;
                    for (const id of list) {
                        if (seen.size >= this.maxCandidates) { this.capped++; return best; }
                        consider(id);
                    }
                }
            }
        }
        return best;
    }
}

// ---------- Config ----------
export const DEFAULT_THRESHOLD = 0.92;
export const MIN_THRESHOLD = 0.8;
const MODES = ['exact', 'normalised', 'fuzzy'];
const OUTPUTS = ['unique-items', 'duplicate-items', 'nothing'];
const OPS = ['equals', 'notEquals', 'contains', 'notContains', 'startsWith', 'endsWith', 'greaterThan', 'greaterOrEqual', 'lessThan', 'lessOrEqual', 'isEmpty', 'isNotEmpty'];
const strings = (v, name) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`"${name}" must be a list of field names.`);
    return [...new Set(v.map((x) => x.trim()).filter(Boolean))];
};
const mode = (v, name) => {
    const m = v === 'normalized' ? 'normalised' : v;
    if (!MODES.includes(m)) throw new Error(`"${name}" must be exact, normalised or fuzzy.`);
    return m;
};
const thresholdOf = (v, name) => {
    if (v === undefined || v === null || v === '') return DEFAULT_THRESHOLD;
    const n = Number(v);
    if (!Number.isFinite(n) || n < MIN_THRESHOLD || n > 1) throw new Error(`"${name}" must be between ${MIN_THRESHOLD} and 1.`);
    return n;
};

export function parseConfig(input = {}) {
    const defMode = mode(input.matchMode ?? 'normalised', 'matchMode');
    const defThreshold = thresholdOf(input.fuzzyThreshold, 'fuzzyThreshold');
    const fields = strings(input.dedupFields, 'dedupFields');
    const rules = [];
    if (fields.length) rules.push({ name: fields.join(' + '), fields, mode: defMode, threshold: defThreshold });
    const extra = input.extraRules ?? [];
    if (!Array.isArray(extra)) throw new Error('"extraRules" must be a list.');
    if (extra.length > 10) throw new Error('"extraRules" can hold at most 10 rules.');
    extra.forEach((r, i) => {
        const label = `extraRules[${i}]`;
        if (!isObj(r)) throw new Error(`${label} must be an object with "fields".`);
        const f = strings(r.fields, `${label}.fields`);
        if (!f.length) throw new Error(`${label} needs at least one field.`);
        rules.push({ name: String(r.name ?? f.join(' + ')).slice(0, 100), fields: f, mode: mode(r.matchMode ?? defMode, `${label}.matchMode`), threshold: thresholdOf(r.fuzzyThreshold ?? defThreshold, `${label}.fuzzyThreshold`) });
    });
    const names = new Set();
    for (const r of rules) { const base = r.name; for (let n = 2; names.has(r.name); n++) r.name = `${base} (${n})`; names.add(r.name); }
    for (const r of rules) if (r.fields.includes('*') && r.fields.length > 1) throw new Error('Use "*" (the whole row) on its own, not with other fields.');

    const fieldTypes = input.fieldTypes ?? {};
    if (!isObj(fieldTypes)) throw new Error('"fieldTypes" must be an object such as {"website": "url"}.');
    for (const [k, t] of Object.entries(fieldTypes)) if (!own(FIELD_TYPES, t)) throw new Error(`fieldTypes.${k} must be one of: ${Object.keys(FIELD_TYPES).join(', ')}.`);

    const keep = input.keep ?? 'first';
    if (!['first', 'last', 'mostComplete'].includes(keep)) throw new Error('"keep" must be first, last or mostComplete.');

    if (input.renameFields !== undefined && input.renameFields !== null && !isObj(input.renameFields)) throw new Error('"renameFields" must be an object such as {"companyName": "company"}.');
    const rename = { ...parseRenameLines(input.renameColumns), ...input.renameFields };
    if (!isObj(rename) || Object.values(rename).some((v) => typeof v !== 'string' || !v.trim())) throw new Error('"renameFields" must be an object such as {"companyName": "company"}.');

    const listed = input.filters ?? [];
    if (!Array.isArray(listed)) throw new Error('"filters" must be a list.');
    const typed = parseFilterLines(input.keepRowsWhere);
    const filters = [...listed, ...typed];
    filters.forEach((f, i) => {
        if (!isObj(f) || typeof f.field !== 'string' || !f.field.trim()) throw new Error(`filters[${i}] needs a "field".`);
        if (!OPS.includes(f.operator)) throw new Error(`filters[${i}].operator must be one of: ${OPS.join(', ')}.`);
        if (!f.operator.endsWith('mpty') && isBlank(f.value)) throw new Error(`filters[${i}] needs a "value".`);
        if (/Than|OrEqual/.test(f.operator) && toComparable(f.value) === null) throw new Error(`${i < listed.length ? `filters[${i}].value` : `"keepRowsWhere": "${f.value}"`} must be a number or a date, written like 1200.50 or 2026-01-31.`);
    });
    const sort = strings(input.sortBy, 'sortBy').map((s) => {
        const [, field, order] = s.match(/^(.*?)(?:\s+(asc|desc))?$/is);
        return { field, desc: order?.toLowerCase() === 'desc' };
    });

    const output = input.output ?? 'unique-items';
    if (!OUTPUTS.includes(output)) throw new Error(`"output" must be one of: ${OUTPUTS.join(', ')}.`);
    if (output !== 'unique-items' && !rules.length) throw new Error(`"output": "${output}" needs "dedupFields" or "extraRules".`);

    if (!['all', 'any'].includes(input.filterMatch ?? 'all')) throw new Error('"filterMatch" must be all or any.');

    return {
        rules, fieldTypes, keep, filters, typedFilterFields: typed.map((f) => f.field), filterMatch: input.filterMatch ?? 'all',
        rename: Object.entries(rename).map(([a, b]) => [a.trim(), b.trim()]).filter(([a, b]) => a !== b),
        select: strings(input.selectFields, 'selectFields'),
        drop: strings(input.dropFields, 'dropFields'),
        sort,
        output,
        align: Boolean(input.alignFieldNames),
        merge: Boolean(input.mergeDuplicates),
        // Without duplicate rules the run only converts or combines, and values stay as they are unless this is asked for.
        trim: rules.length ? input.trimWhitespace !== false : Boolean(input.trimWhenConverting),
        addRowInfo: Boolean(input.addRowInfo),
        explain: Boolean(input.outputDuplicates),
        maxCandidates: 5000,
    };
}

// ---------- Cleaning ----------
function toComparable(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    const s = v.trim().replace(/^([-+]?)\s*(?:[$€£¥₹]|USD|EUR|GBP|CAD|AUD)\s*(?=[\d-])/i, '$1');
    if (/^[-+]?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) { const t = Date.parse(s); return Number.isNaN(t) ? null : { date: t }; }
    return null;
}
function compare(a, b) {
    const x = toComparable(a);
    const y = toComparable(b);
    if (x === null || y === null || (typeof x !== typeof y)) return NaN;
    return typeof x === 'object' ? x.date - y.date : x - y;
}
/** Equal as numbers or dates. Long digit strings are left to the text comparison, because as numbers they lose digits. So are codes such as 00123, which is not 123. */
const sameValue = (a, b) => compare(a, b) === 0 && ![a, b].some((v) => typeof v === 'string' && /^\s*0\d/.test(v)) && ![a, b].some((v) => typeof v !== 'object' && Math.abs(Number(v)) > Number.MAX_SAFE_INTEGER);
export function matchesFilter(row, { field, operator, value }) {
    const v = getField(row, field);
    if (operator === 'isEmpty') return isBlank(v);
    if (operator === 'isNotEmpty') return !isBlank(v);
    const a = fold(v);
    const b = fold(value);
    switch (operator) {
        case 'equals': return a === b || sameValue(v, value);
        case 'notEquals': return !(a === b || sameValue(v, value));
        case 'contains': return a.includes(b);
        case 'notContains': return !a.includes(b);
        case 'startsWith': return a.startsWith(b);
        case 'endsWith': return a.endsWith(b);
        case 'greaterThan': return compare(v, value) > 0;
        case 'greaterOrEqual': return compare(v, value) >= 0;
        case 'lessThan': return compare(v, value) < 0;
        default: return compare(v, value) <= 0;
    }
}
const trimAll = (v) => {
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v)) return v.map(trimAll);
    if (isObj(v)) { for (const k of Object.keys(v)) setField(v, k, trimAll(v[k])); }
    return v;
};
const completeness = (row) => Object.entries(row).reduce((n, [f, v]) => n + (isMissing(v, f) ? 0 : 1), 0);

/** 5 and "5" are the same, so CSV and JSON rows can match. */
const asText = (v) => {
    if (Array.isArray(v)) return v.map(asText);
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asText(x)]));
    return v === null ? null : String(v);
};

// ---------- Field names and order ----------
/** "Company Name", "company_name" and "companyName" give the same key. Other symbols stay, and so does a break between two digits. */
const nameKey = (name) => fold(name).replace(/(?<=\p{N})[\s_-]+(?=\p{N})/gu, '\u0001').replace(/[\s_-]+/g, '');
/** Gives spellings of one field name a single name: the one used in the settings, or else the first one in the input. */
function alignNames(rows, cfg) {
    const main = new Map(); // key -> name
    const apart = new Set(); // keys that must be left alone
    const keys = new Map(); // name -> key
    const keyOf = (name) => { let k = keys.get(name); if (k === undefined) { k = nameKey(name); keys.set(name, k); } return k; };
    const used = [...cfg.rules.flatMap((r) => r.fields), ...cfg.rename.map(([from]) => from), ...cfg.filters.map((f) => f.field), ...cfg.sort.map((s) => s.field), ...cfg.select, ...cfg.drop, ...Object.keys(cfg.fieldTypes)];
    for (const name of used) { const k = keyOf(name); if (main.has(k) && main.get(k) !== name) apart.add(k); else main.set(k, name); }
    for (const { data } of rows) {
        const here = new Set();
        for (const name of Object.keys(data)) {
            const k = keyOf(name);
            if (!k || here.has(k)) apart.add(k); // one row has both names, so they are different fields
            here.add(k);
            if (!main.has(k)) main.set(k, name);
        }
    }
    const changed = {};
    for (const [name, k] of keys) if (!apart.has(k) && main.get(k) !== name) setField(changed, name, main.get(k));
    if (!Object.keys(changed).length) return changed;
    for (const r of rows) {
        if (!Object.keys(r.data).some((name) => own(changed, name))) continue;
        const data = {};
        for (const [name, v] of Object.entries(r.data)) setField(data, own(changed, name) ? changed[name] : name, v);
        r.data = data;
    }
    return changed;
}

/** "1.200,50", "45%", "31.01.2026" and "01/31/2026": numbers and dates that can only be sorted as text. */
const SORTED_AS_TEXT = /^[-+]?[\d.' ]*\d,\d+(\s?\D{1,3})?$|^[-+]?[\d.]+\s?%$|^\d{1,2}([./-])\d{1,2}\2\d{4}\b/;
/** Numbers, then dates, then text; empty values last in both directions. Equal rows keep their order. */
function sortRows(list, sort) {
    const keyed = list.map((it) => ({ it, keys: sort.map(({ field }) => {
        const v = getField(it.data, field);
        if (isMissing(v, field)) return null;
        const c = toComparable(v);
        return c === null ? [2, fold(v)] : typeof c === 'object' ? [1, c.date] : [0, c];
    }) }));
    const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    return keyed.sort((a, b) => {
        for (let i = 0; i < sort.length; i++) {
            const [x, y] = [a.keys[i], b.keys[i]];
            if (!x || !y) { if (x || y) return x ? -1 : 1; continue; }
            const d = order(x[0], y[0]) || order(x[1], y[1]);
            if (d) return sort[i].desc ? -d : d;
        }
        return 0;
    }).map((k) => k.it);
}

// ---------- Main ----------
const MAX_EXAMPLES = 20;
const short = (v) => { const s = stableString(v); return s.length > 80 ? `${s.slice(0, 77)}...` : s; };
const pause = () => new Promise((r) => { setImmediate(r); });

/**
 * rows: [{ id, data }] in input order. Row data may be changed in place.
 * Rows with filterOnly must come first. They take part in the matching but are never output: a row that matches one is a duplicate.
 * Returns the kept rows, the removed rows with reasons, the conflicts and the report.
 * With a history (see history.js), rows that earlier runs have output are left out, and the result has a fingerprint
 * that changes if the output rows or their keys change.
 */
export async function processRows(rows, cfg, history = null, guard = null) {
    const warnings = [];
    // Columns that this program added, such as "_sheet". They say where a row comes from, so they are not compared or filled.
    const added = new Set([cfg.originField, ...(cfg.addedFields ?? [])].filter(Boolean));
    let renameCollisions = 0;
    const uncomparable = new Map(); // field -> rows whose value cannot be compared with the filter value
    const comparable = new Set();
    const unreadable = new Map(); // field -> example
    const renamed = new Set();
    let kept = [];
    let refs = 0; // number of filterOnly rows, which stay in front
    while (refs < rows.length && rows[refs].filterOnly) refs++;
    const mainRows = refs ? rows.slice(refs) : rows;

    // 1. Trim and align names, 2. rename, 3. filter.
    if (cfg.trim) for (const r of rows) trimAll(r.data);
    const aligned = cfg.align ? alignNames(refs ? [...mainRows, ...rows.slice(0, refs)] : rows, cfg) : null;
    for (const r of rows) {
        // All values are taken out first, so {a: "b", b: "a"} swaps two fields.
        const moves = cfg.rename.map(([from, to]) => [from, to, getField(r.data, from)]).filter(([, , v]) => v !== undefined);
        for (const [from] of moves) { renamed.add(from); deleteField(r.data, from); }
        const back = [];
        for (const [from, to, v] of moves) {
            const cur = getField(r.data, to);
            if (isBlank(cur)) setField(r.data, to, v);
            else if (stableString(cur) !== stableString(v)) { renameCollisions++; back.push([from, v]); } // both hold different values: keep both columns
        }
        for (const [from, v] of back) if (isBlank(getField(r.data, from))) setField(r.data, from, v);
        if (moves.length) r.data = { ...r.data }; // after a delete, JavaScript keeps the row in a form that takes far more memory
        if (r.filterOnly) { kept.push(r); continue; }
        for (const f of cfg.filters) if (/Than|OrEqual/.test(f.operator)) { const v = getField(r.data, f.field); if (isMissing(v, f.field)) continue; if (Number.isNaN(compare(v, f.value))) { uncomparable.set(f.field, (uncomparable.get(f.field) ?? 0) + 1); if (!unreadable.has(f.field)) unreadable.set(f.field, short(v)); } else comparable.add(f.field); }
        if (!cfg.filters.length || (cfg.filterMatch === 'any' ? cfg.filters.some((f) => matchesFilter(r.data, f)) : cfg.filters.every((f) => matchesFilter(r.data, f)))) kept.push(r);
    }
    const filteredOut = rows.length - kept.length;
    if (filteredOut) for (const f of new Set(cfg.filters.map((x) => x.field))) if (mainRows.every((r) => getField(r.data, f) === undefined)) {
        // A typing mistake must not cost the price of a full run.
        if (kept.length === refs && cfg.typedFilterFields.includes(f)) throw new Error(`"keepRowsWhere": no row has a column "${f}", so no rows would be left. Check the spelling, and use the new name if you renamed it. Nothing was written.`);
        warnings.push(`Filter: no row has a field "${f}". Check the spelling.`);
    }
    if (rows.length) for (const [from] of cfg.rename) if (!renamed.has(from)) warnings.push(`Rename: no row has a column "${from}". Check the spelling.`);
    if (renameCollisions) warnings.push(`${renameCollisions} renames were skipped because the row already had a different value in the target field. Both fields were kept.`);

    for (const [f, c] of uncomparable) {
        const example = `such as "${unreadable.get(f)}". Numbers must look like 1200.50 and dates like 2026-01-31.`;
        if (kept.length === refs && !comparable.has(f) && /\d/.test(unreadable.get(f)) && cfg.typedFilterFields.includes(f)) throw new Error(`"keepRowsWhere": no value in the column "${f}" could be compared with the filter value, ${example} No rows would be left. Nothing was written.`);
        warnings.push(`${c} rows have a "${f}" value that could not be read as the same kind of number or date as the filter value, so they did not pass that filter, ${example}`);
    }
    if (rows.length && kept.length === refs) warnings.push('The filters removed every row. Check the filter values.');

    // 4. Group duplicates.
    const items = kept;
    const n = items.length;
    const parent = Int32Array.from({ length: n }, (_, i) => i);
    const reasons = new Array(n);
    const links = new Array(n); // the two rows and the rule behind each reason
    const find = (i) => {
        let r = i;
        while (parent[r] !== r) r = parent[r];
        while (parent[i] !== r) { const next = parent[i]; parent[i] = r; i = next; }
        return r;
    };
    const rules = cfg.rules.map((r) => {
        const whole = r.fields[0] === '*';
        const types = r.fields.map((f) => {
            if (whole) return 'row';
            if (own(cfg.fieldTypes, f)) return cfg.fieldTypes[f];
            const before = history?.typesFor(r)?.[r.fields.indexOf(f)];
            if (before) return before;
            const samples = [];
            for (let i = 0; i < n && samples.length < 50; i += Math.max(1, Math.floor(n / 200))) { const v = getField(items[i].data, f); if (!isBlank(v)) samples.push(v); }
            return guessType(f, samples);
        });
        if (!whole && n) for (const f of r.fields) if (!items.some((it) => !isBlank(getField(it.data, f)))) warnings.push(`Rule "${r.name}": field "${f}" is empty or missing in every row, so this rule cannot match anything. Check the spelling.`);
            else if (refs && !items.slice(0, refs).some((it) => !isBlank(getField(it.data, f)))) warnings.push(`Rule "${r.name}": field "${f}" is empty or missing in every row of "datasetIdsOfFilterItems", so this rule leaves out no rows because of them. Check the spelling.`);
        const fuzzyAt = r.mode === 'fuzzy' && !whole ? types.map((t, i) => (t === 'text' || t === 'company' ? i : -1)).filter((i) => i >= 0) : [];
        if (r.mode === 'fuzzy' && !fuzzyAt.length) warnings.push(`Rule "${r.name}": links, emails, phones and whole rows are never matched fuzzily. Normalised matching was used.`);
        if (r.mode === 'fuzzy' && r.threshold < 0.88) warnings.push(`Rule "${r.name}": a fuzzy threshold of ${r.threshold} can merge different things. Review the duplicates file.`);
        // Search on the most varied field; the others are checked afterwards.
        let pivot = -1;
        if (fuzzyAt.length) {
            let most = -1;
            for (const i of fuzzyAt) {
                const d = new Set();
                for (let k = 0; k < Math.min(n, 5000); k++) d.add(fold(getField(items[k].data, r.fields[i])));
                if (d.size > most) { most = d.size; pivot = i; }
            }
        }
        const past = history?.hasher(r, types);
        if (past && history.keysBefore && !past.known) warnings.push(`Rule "${r.name}": the history has no keys for this rule, because the fields, the match mode or the field types are new. Rows that only this rule could recognise count as new in this run.`);
        if (past && r.mode === 'fuzzy' && fuzzyAt.length) warnings.push(`Rule "${r.name}": the history remembers normalised values. Typos are matched within this run, but not against rows from earlier runs.`);
        return { ...r, past, whole, types, fuzzyAt, pivot, keys: new Map(), index: pivot >= 0 ? new FuzzyIndex(r.threshold, cfg.maxCandidates) : null, prepared: new Map(), groups: new Map(), groupOf: new Map(), emptyKeyRows: 0, genericRows: 0, genericValues: new Map(), removed: 0 };
    });

    let roundedRows = 0;
    // Rows that were not merged because the value is too generic. The most frequent values are shown in the report.
    const generic = (rule, v) => {
        rule.genericRows++;
        const s = short(v);
        if (rule.genericValues.has(s) || rule.genericValues.size < 1000) rule.genericValues.set(s, (rule.genericValues.get(s) ?? 0) + 1);
    };
    const keyParts = (rule, row) => {
        if (rule.whole ? lostDigits(row) : rule.fields.some((f) => lostDigits(getField(row, f)))) { roundedRows++; return null; }
        if (rule.whole) {
            const blank = Object.entries(row).every(([k, v]) => added.has(k) || isBlank(v));
            if (blank) return null;
            // Blank and missing fields count as the same, so CSV and JSON rows can match.
            const text = (skip) => { const s = stableString(asText(Object.fromEntries(Object.entries(row).filter(([k, v]) => !skip(k) && !isBlank(v))))); return rule.mode === 'exact' ? s : fold(s); };
            const out = [text((k) => added.has(k))];
            if (history?.old && cfg.addedFields?.length) out.oldKey = text((k) => k === cfg.originField);
            return out;
        }
        const out = [];
        const verdicts = [];
        for (let i = 0; i < rule.fields.length; i++) {
            const v = getField(row, rule.fields[i]);
            if (isBlank(v)) return null;
            if (rule.mode === 'exact') { out.push(stableString(v)); continue; }
            if (PLACEHOLDER.has(fold(v)) && !(fold(v) === 'na' && isCodeField(rule.fields[i]))) return null;
            const type = rule.types[i];
            const norm = type === 'text' && caseMatters(rule.fields[i], v) ? v.trim() : FIELD_TYPES[type](v);
            if (!norm) return null;
            const verdict = judge(type, norm, v, (s) => PLACEHOLDER.has(s));
            if (verdict === 'none') { generic(rule, v); return false; }
            verdicts.push(verdict);
            out.push(norm);
        }
        if (rule.mode === 'exact') return out;
        // A personal address or a site of one's own identifies the row, whatever the other fields hold.
        const strong = verdicts.some((x, i) => !x && ['email', 'url', 'domain'].includes(rule.types[i]));
        const weak = verdicts.indexOf('weak');
        if (weak >= 0 && !strong && verdicts.every((x, i) => x || (rule.types[i] === 'text' && verdicts[weak] === 'weak' && rule.types[weak] === 'company'))
            && !verdicts.includes('shared')) { generic(rule, getField(row, rule.fields[weak])); return false; }
        if (!strong) out.guard = verdicts.includes('sameName') ? 'sameName' : verdicts.includes('shared') ? 'shared' : '';
        if (out.guard) out.guardedValue = getField(row, rule.fields[verdicts.indexOf(out.guard)]);
        return out;
    };

    const seenRow = history ? new Uint8Array(n) : null; // 1: has a key, 2: a key is in the history
    const digest = history ? createHash('sha256') : null;
    for (let i = 0; i < n; i++) {
        if (i % 2000 === 1999) await pause();
        if (guard && i % 250 === 249) { guard.checkTime(); guard.checkMemory(0.92); }
        for (const rule of rules) {
            const parts = keyParts(rule, items[i].data);
            if (parts === false) continue;
            if (!parts) { rule.emptyKeyRows++; continue; }
            const key = parts.length === 1 ? parts[0] : JSON.stringify(parts);
            const { guard } = parts;
            const names = guard ? namesOf(items[i].data, isMissing) : null;
            if (history && i >= refs) {
                // With a shared phone or mailbox, the name is part of what a later run recognises.
                const withNames = (k, list) => (list?.length ? `${k}\u0003${JSON.stringify(list)}` : k);
                const h = rule.past.hash(withNames(key, names));
                digest.update(items[i].id).update(h);
                let known = history.check(h);
                // The first run after an update also recognises rows by the key that the earlier version wrote.
                if (!known && history.old && (guard || parts.oldKey)) known = history.old.has(rule.past.hash(parts.oldKey ?? withNames(key, oldNamesOf(items[i].data, isMissing))));
                seenRow[i] = known || seenRow[i] === 2 ? 2 : 1;
            }
            let part = null;
            let sameKey = null;
            if (guard) {
                sameKey = rule.groups.get(key);
                if (!sameKey) rule.groups.set(key, sameKey = new NameGroups());
                part = sameKey.find(names, guard === 'sameName');
            }
            let hit = guard ? part?.row : rule.keys.get(key);
            let score = 1;
            let how = rule.mode === 'exact' ? 'exact' : 'normalised';
            if (hit === undefined && rule.index) {
                const equal = parts.filter((_, k) => !rule.fuzzyAt.includes(k)).join('\u0002');
                const p = FuzzyIndex.prepare(parts[rule.pivot], equal);
                const best = rule.index.find(p, (id) => {
                    const other = rule.prepared.get(id);
                    if (guard && rule.groupOf.get(id)?.names.some((x) => compareNames(names, x) < 0)) return 0;
                    let min = 1;
                    for (const k of rule.fuzzyAt) { min = Math.min(min, similarity(parts[k], other[k], rule.threshold)); if (min < rule.threshold) return 0; }
                    return min;
                });
                if (best) { hit = best.id; part = rule.groupOf.get(hit) ?? null; if (part && part.names.length < 50) part.names.push(names); score = best.score; how = 'fuzzy'; } else { rule.index.add(p, i); rule.prepared.set(i, parts); }
            }
            if (guard) {
                if (hit === undefined && sameKey.parts.length) generic(rule, parts.guardedValue);
                const joined = hit === undefined || how !== 'fuzzy' ? sameKey.add(names, i, part) : null;
                if (hit === undefined && rule.index) rule.groupOf.set(i, joined);
                if (hit === undefined) continue;
            }
            if (hit === undefined) { rule.keys.set(key, i); continue; }
            // Fuzzy hits are not registered as new keys: every fuzzy match is against the first row, so A~B~C cannot drift.
            const a = find(hit);
            const b = find(i);
            if (a === b) continue;
            const [root, child] = a < b ? [a, b] : [b, a];
            parent[child] = root;
            reasons[child] = { rule: rule.name, match: how, score: Math.round(score * 1000) / 1000, matchedRow: items[child === i ? hit : i].id };
            if (child !== i && reasons[child]) reasons[child].linkedBy = items[i].id;
            links[child] = [rule, i, hit, guard === 'shared'];
        }
    }
    if (roundedRows) warnings.push(`${roundedRows} matches were not tried, because a duplicate field holds a whole number above ${Number.MAX_SAFE_INTEGER}, or a number shortened by a spreadsheet such as 1.41556E+10. Its last digits were lost before this run could read it, so different IDs can look the same. Store long IDs as text.`);
    for (const rule of rules) {
        if (rule.genericRows) {
            const top = [...rule.genericValues].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([v]) => `"${v}"`).join(', ');
            warnings.push(`Rule "${rule.name}": ${rule.genericRows} rows were left alone, because the value is too generic to show that two rows are the same, such as ${top}. It is not a real value, or rows with different names share it. Exact matching has no such check.`);
        }
        if (rule.index?.capped) warnings.push(`Rule "${rule.name}": ${rule.index.capped} rows had more than ${cfg.maxCandidates} similar candidates, so some fuzzy matches may be missed.`);
    }

    const explain = (rule, i, hit) => {
        if (rule.whole) return `${items[i].id} and ${items[hit].id} have the same values in all fields.`;
        return `${items[i].id} and ${items[hit].id}: ${rule.fields.map((f) => {
            const [x, y] = [getField(items[i].data, f), getField(items[hit].data, f)];
            if (stableString(x) === stableString(y)) return `same ${f} "${short(x)}"`;
            const t = rule.types[rule.fields.indexOf(f)];
            return FIELD_TYPES[t](x) === FIELD_TYPES[t](y) ? `same ${f}, written as "${short(x)}" and "${short(y)}"` : `similar ${f}, "${short(x)}" and "${short(y)}"`;
        }).join('; ')}.`;
    };

    // If any row of a group was output before, the whole group is old.
    const removed = new Uint8Array(n);
    let seenBefore = 0;
    let withoutKey = 0;
    if (history) {
        const old = new Uint8Array(n);
        for (let i = 0; i < n; i++) { if (seenRow[i] === 2) old[find(i)] = 1; if (i >= refs && !seenRow[i]) withoutKey++; }
        for (let i = 0; i < n; i++) if (old[find(i)]) { removed[i] = 1; if (i >= refs) seenBefore++; }
        if (withoutKey) warnings.push(`${withoutKey} rows have no value that identifies them, so the history cannot recognise them. They are output in every run.`);
    }

    // 5. Pick the row to keep, 6. fill blanks and record conflicts.
    const groups = new Map();
    for (let i = 0; i < n; i++) { if (removed[i]) continue; const r = find(i); if (r !== i) { if (!groups.has(r)) groups.set(r, [r]); groups.get(r).push(i); } }
    const typeOf = new Map();
    for (const r of rules) if (!r.whole) r.fields.forEach((f, i) => typeOf.set(f, r.types[i]));
    const guess = (f, v) => { if (!typeOf.has(f)) typeOf.set(f, cfg.fieldTypes[f] ?? guessType(f, [v])); return typeOf.get(f); };

    const duplicates = [];
    const conflicts = [];
    const conflictsByField = {};
    const filledByField = {};
    let fieldsFilled = 0;
    const info = new Map();
    const differences = {}; // field -> removed rows whose value differs from the kept row
    let differentNames = 0;
    const peopleColumns = new Map(); // column -> removed rows with another value that looks like a person
    const replaced = [];
    const examples = [];
    const norm = (f, v) => FIELD_TYPES[guess(f, v)](v);
    let compared = 0;
    let groupCount = 0;
    let foundInFilter = 0;
    const duplicateRows = [];
    for (const [root, members] of groups) {
        const listed = root < refs; // the group holds a filterOnly row, so none of its rows is output
        const others = listed ? members.filter((m) => m >= refs) : members;
        if (!others.length) continue;
        groupCount++;
        if (listed) foundInFilter += others.length;
        let order = listed ? [root, ...others] : members;
        if (cfg.keep === 'last' && !listed) order = [...members].reverse();
        if (cfg.keep === 'mostComplete' && !listed) {
            const c = new Map(members.map((m) => [m, completeness(items[m].data)]));
            order = [...members].sort((a, b) => c.get(b) - c.get(a) || a - b);
        }
        const [k, ...rest] = order;
        const keeper = items[k];
        const meta = { merged: rest.map((m) => items[m].id), filled: {}, conflicts: [] };
        for (const m of rest) {
            if (guard && ++compared % 1000 === 0) { guard.checkTime(); guard.checkMemory(0.92); }
            removed[m] = 1;
            duplicateRows.push(m);
            // The first row of a group has no reason of its own; it shares the link that joined the kept row.
            const why = reasons[m] ?? reasons[k] ?? reasons[members[1]];
            rules.find((r) => r.name === why.rule).removed++;
            const [a, b] = [keeper.data, items[m].data];
            const differ = Object.keys(b).filter((f) => !added.has(f) && !isMissing(b[f], f) && own(a, f) && !isMissing(a[f], f) && stableString(a[f]) !== stableString(b[f]) && norm(f, a[f]) !== norm(f, b[f]));
            for (const f of differ) setField(differences, f, (own(differences, f) ? differences[f] : 0) + 1);
            const link = links[m] ?? links[k] ?? links[members[1]];
            let otherName = differ.length > 0 && compareNames(namesOf(a, isMissing, true), namesOf(b, isMissing, true)) < 0;
            if (otherName) differentNames++;
            else if (link[3]) for (const f of differ) if (looksLikeOtherPerson(f, a[f], b[f])) { otherName = true; peopleColumns.set(f, (peopleColumns.get(f) ?? 0) + 1); }
            const spelled = !link[0].whole && link[0].fields.some((f) => stableString(getField(items[link[1]].data, f)) !== stableString(getField(items[link[2]].data, f)));
            // The riskiest merges come first: different names, then the lowest score, then values that are written differently.
            const example = { risk: (otherName ? 1 : 0) + (1 - why.score) + (spelled ? 0.001 : 0), link, removedRow: items[m].id, keptRow: keeper.id, differ, a, b };
            if (examples.length < MAX_EXAMPLES || example.risk > examples.at(-1).risk) {
                example.why = explain(...example.link);
                example.differentValues = Object.fromEntries(differ.slice(0, 10).map((f) => [f, { kept: short(a[f]), removed: short(b[f]) }]));
                examples.push(example);
                examples.sort((x, y) => y.risk - x.risk);
                examples.length = Math.min(examples.length, MAX_EXAMPLES);
            }
            if (cfg.explain) why.why = explain(...example.link);
            duplicates.push({ rowId: items[m].id, keptRowId: keeper.id, reason: m === root && k !== root ? { ...why, matchedRow: why.linkedBy ?? keeper.id } : why, row: cfg.merge ? { ...items[m].data } : items[m].data });
        }
        if (cfg.merge && !listed) {
            const fill = (target, other, path, id, depth) => {
                for (const [key, v] of Object.entries(other)) {
                    if (isMissing(v, key) || (!path && added.has(key))) continue;
                    const f = path + key;
                    const cur = own(target, key) ? target[key] : undefined;
                    if (isMissing(cur, key)) {
                        if (!isBlank(cur)) replaced.push({ keptRowId: keeper.id, field: f, oldValue: cur, newValue: v, otherRowId: id });
                        // Copied, because a later fill inside it must not change the removed row.
                        setField(target, key, typeof v === 'object' ? structuredClone(v) : v);
                        meta.filled[f] = id;
                        fieldsFilled++;
                        filledByField[f] = (filledByField[f] ?? 0) + 1;
                    } else if (isObj(cur) && isObj(v) && depth < 10) fill(cur, v, `${f}.`, id, depth + 1);
                    else if (stableString(cur) !== stableString(v) && FIELD_TYPES[guess(f, v)](cur) !== FIELD_TYPES[guess(f, v)](v)) {
                        conflicts.push({ keptRowId: keeper.id, field: f, keptValue: cur, otherValue: v, otherRowId: id });
                        meta.conflicts.push({ field: f, otherValue: v, otherRowId: id });
                        conflictsByField[f] = (conflictsByField[f] ?? 0) + 1;
                    }
                }
            };
            for (const m of rest) fill(keeper.data, items[m].data, '', items[m].id, 0);
        }
        info.set(k, meta);
    }

    if (differentNames) warnings.push(`${differentNames} removed rows have a clearly different name from the row that was kept. They may be different people or companies. See "mergeExamples", and add a second field if they must stay apart.`);

    for (const [f, c] of peopleColumns) warnings.push(`${c} removed rows share a phone number or mailbox with the row that was kept, but have another value in "${short(f)}" that looks like a person's name. They may be different people. See "mergeExamples", and add "${short(f)}" to the duplicate fields if they must stay apart.`);
    const replacedByField = {};
    for (const r of replaced) setField(replacedByField, r.field, (own(replacedByField, r.field) ? replacedByField[r.field] : 0) + 1);

    // 7. Sort, 8. choose output fields.
    const out = [];
    let order = [];
    let uniqueRows = 0;
    for (let i = refs; i < n; i++) if (!removed[i]) { uniqueRows++; if (cfg.output === 'unique-items') order.push({ i, data: items[i].data }); }
    // Copies, because the same rows can also be saved with the reason why they were removed.
    if (cfg.output === 'duplicate-items') order = duplicateRows.sort((a, b) => a - b).map((i) => ({ i, data: cfg.drop.length ? structuredClone(items[i].data) : items[i].data }));
    if (cfg.sort.length) {
        for (const { field } of cfg.sort) if (order.length && order.every((r) => isBlank(getField(r.data, field)))) warnings.push(`"sortBy": field "${field}" is empty or missing in every row. Check the spelling.`);
        for (const { field } of cfg.sort) {
            const odd = order.find((r) => { const v = getField(r.data, field); return typeof v === 'string' && SORTED_AS_TEXT.test(v.trim()) && toComparable(v) === null; });
            if (odd) warnings.push(`"sortBy": field "${field}" has values such as "${short(getField(odd.data, field))}", which are sorted as text, so the order may be wrong. Numbers must look like 1200.50 and dates like 2026-01-31.`);
        }
        order = sortRows(order, cfg.sort);
    }
    for (const [setting, fields] of [['selectFields', cfg.select], ['dropFields', cfg.drop]]) {
        for (const f of fields) if (order.length && order.every((r) => getField(r.data, f) === undefined)) warnings.push(`"${setting}": no row has a column "${f}". Check the spelling, and use the new name if you renamed it.`);
    }
    for (const row of order) {
        const { i } = row;
        let { data } = row;
        digest?.update(`\n${items[i].id}`);
        if (cfg.select.length) {
            const picked = {};
            for (const f of cfg.select) { const v = getField(data, f); if (v !== undefined || !cfg.omitMissing) setField(picked, f, v === undefined ? null : v); }
            data = picked;
        }
        for (const f of cfg.drop) deleteField(data, f);
        if (cfg.drop.length) data = { ...data }; // takes less memory, see above
        if (cfg.addRowInfo) {
            const m = info.get(i);
            data = { ...data, _rowId: items[i].id, _mergedRowIds: m?.merged ?? [], _filledFrom: m?.filled ?? {}, _conflicts: m?.conflicts ?? [] };
        }
        out.push(data);
    }
    if (!rules.length) warnings.push('No duplicate fields were given, so no duplicates were removed.');

    return {
        rows: out,
        duplicates,
        conflicts,
        replaced,
        ...(digest ? { fingerprint: digest.digest('hex') } : {}),
        report: {
            rowsIn: mainRows.length,
            rowsRemovedByFilters: filteredOut,
            duplicatesRemoved: duplicates.length,
            ...(refs ? { filterRowsRead: refs, rowsFoundInFilterDatasets: foundInFilter } : {}),
            ...(history ? { rowsSeenInEarlierRuns: seenBefore, rowsWithoutKey: withoutKey } : {}),
            rowsOut: out.length,
            ...(cfg.output === 'unique-items' ? {} : { output: cfg.output, uniqueRows }),
            duplicateGroups: groupCount,
            fieldsFilled,
            filledByField,
            ...(replaced.length ? { placeholdersReplaced: { count: replaced.length, byField: replacedByField, examples: replaced.slice(0, MAX_EXAMPLES).map((r) => ({ ...r, newValue: short(r.newValue) })) } } : {}),
            conflicts: conflicts.length,
            conflictsByField,
            differencesByField: differences,
            removedRowsWithDifferentName: differentNames,
            mergeExamples: examples.map(({ removedRow, keptRow, why, differentValues }) => ({ removedRow, keptRow, why, differentValues })),
            ...(aligned ? { fieldNamesAligned: aligned } : {}),
            rules: rules.map((r) => ({
                name: r.name, matchMode: r.index || r.mode !== 'fuzzy' ? r.mode : 'normalised',
                ...(r.index ? { fuzzyThreshold: r.threshold, comparisons: r.index.comparisons } : {}),
                comparedAs: Object.fromEntries(r.fields.map((f, i) => [f, r.types[i]])),
                duplicatesRemoved: r.removed, rowsSkippedBecauseKeyIsEmpty: r.emptyKeyRows, rowsLeftAloneBecauseValueIsGeneric: r.genericRows,
            })),
            warnings,
        },
    };
}
