// Filters and renames typed as plain lines in the input form, such as "rating > 4" and "companyName = company".
const WORDS = [
    ['is not empty', 'isNotEmpty'], ['is empty', 'isEmpty'],
    ['does not contain', 'notContains'], ['not contains', 'notContains'], ['contains', 'contains'],
    ['does not equal', 'notEquals'], ['not equals', 'notEquals'], ['equals', 'equals'],
    ['starts with', 'startsWith'], ['ends with', 'endsWith'],
    ['is greater than', 'greaterThan'], ['greater than', 'greaterThan'], ['is less than', 'lessThan'], ['less than', 'lessThan'],
    ['>=', 'greaterOrEqual'], ['<=', 'lessOrEqual'], ['!=', 'notEquals'], ['>', 'greaterThan'], ['<', 'lessThan'], ['=', 'equals'],
];
const OPERATOR = new Map(WORDS);
// Words need a space on both sides, so a column such as "contains_nuts" is not cut in two.
const PATTERN = new RegExp(`^(.+?)(?:\\s+(${WORDS.filter(([w]) => /\w/.test(w)).map(([w]) => w.replace(/ /g, '\\s+')).join('|')})(?=\\s|$)|\\s*(>=|<=|!=|>|<|=))\\s*(.*)$`, 'is');

const lines = (v, name) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`"${name}" must be a list of text lines.`);
    return v.map((x) => x.trim()).filter(Boolean);
};
/** 'city contains "York"' means York. A value that needs its quotes can be given in "filters". */
const unquote = (s) => s.trim().match(/^(?:"([^"]*)"|'([^']*)'|[“„]([^“”]*)[“”])$/)?.slice(1).find((x) => x !== undefined)?.trim() ?? s.trim();
export function parseFilterLines(input) {
    return lines(input, 'keepRowsWhere').map((line) => {
        const [, field = '', word, sign, rest = ''] = line.match(PATTERN) ?? [];
        const value = unquote(rest);
        const operator = OPERATOR.get((word ?? sign ?? '').toLowerCase().replace(/\s+/g, ' '));
        const empty = operator?.endsWith('mpty');
        // "a == b" and "a => 4" would otherwise look for the text "= b" or "> 4", find nothing and still cost money.
        if (!operator || (empty ? value : !value) || (sign && /^[=<>]/.test(rest))) throw new Error(`"keepRowsWhere": the line "${line}" was not understood. Write a column, a comparison and a value, such as: rating > 4, city contains York, email is empty.`);
        const second = rest.match(/\s(?:and|or)\s+(.+)$/i)?.[1];
        if (second && value === rest.trim() && PATTERN.test(second)) throw new Error(`"keepRowsWhere": the line "${line}" holds more than one filter. Write each filter on its own line.`);
        return empty ? { field: unquote(field), operator } : { field: unquote(field), operator, value };
    });
}
export function parseRenameLines(input) {
    const out = {};
    for (const line of lines(input, 'renameColumns')) {
        const at = line.indexOf('=');
        const [from, to] = [unquote(line.slice(0, at)), unquote(line.slice(at + 1))];
        if (at < 0 || !from || !to || to.includes('=')) throw new Error(`"renameColumns": the line "${line}" was not understood. Write the old name, = and the new name, such as: companyName = company.`);
        if (Object.prototype.hasOwnProperty.call(out, from)) throw new Error(`"renameColumns": "${from}" is renamed twice.`);
        Object.defineProperty(out, from, { value: to, enumerable: true, configurable: true, writable: true });
    }
    return out;
}
