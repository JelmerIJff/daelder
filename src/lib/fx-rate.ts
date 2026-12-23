/**
 * Parses a rate typed by a person ("1,0850" or "1.0850") into foreign units per euro times 10^6,
 * without floating point. Returns null for anything that is not a positive rate with at most 6 decimals.
 */
export function parseFxRateE6(input: string): number | null {
  const s = input.trim().replace(',', '.');
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'));
  return n > 0 ? n : null;
}

/** 1085000 becomes "1,085000" trimmed to "1,0850" at least. */
export function formatFxRateE6(e6: number): string {
  const int = Math.floor(e6 / 1_000_000);
  const frac = String(e6 % 1_000_000).padStart(6, '0').replace(/0+$/, '').padEnd(4, '0');
  return `${int},${frac}`;
}
