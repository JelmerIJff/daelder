/**
 * CSV writer (RFC 4180: comma, double quotes, CRLF) with a UTF-8 byte order mark so spreadsheet
 * programs read accents correctly. Text that starts like a formula gets a leading apostrophe
 * (OWASP CSV injection); numbers and numeric text (also "-12.50" or "+316...") are written as they
 * are. NULL is an empty field and an empty string a quoted empty field (""), so they stay apart.
 */

const BOM = '\uFEFF';
const FORMULA_START = /^[=+\-@\t\r]/;
const NUMERIC = /^[+-]?\d+([.,]\d+)?$/;

export function csvCell(value: unknown): string {
  let s: string;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'bigint') s = String(value);
  else if (typeof value === 'boolean') s = value ? 'true' : 'false';
  else if (value instanceof Date) s = value.toISOString();
  else if (value instanceof Uint8Array) s = Buffer.from(value).toString('base64');
  else if (typeof value === 'object') s = JSON.stringify(value);
  else {
    s = String(value);
    if (s === '') return '""';
    if (FORMULA_START.test(s) && !NUMERIC.test(s)) s = `'${s}`;
  }
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [columns.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return `${BOM}${lines.join('\r\n')}\r\n`;
}
