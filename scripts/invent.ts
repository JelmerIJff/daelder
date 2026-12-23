import { createHash } from 'node:crypto';

/**
 * Invented amounts and dates for the anonymised test files. An invented value never depends on the
 * size of the original: it only comes from a fixed label and a range, so nothing about the real
 * figures can be worked out from it. The same label always gives the same value, so running a script
 * again gives the same files.
 */

/** A whole number from `min` up to and including `max`, fixed per label. */
export function inventInt(label: string, min: number, max: number): number {
  const n = createHash('sha256').update(`frugalbird test data: ${label}`).digest().readUIntBE(0, 6);
  return min + (n % (max - min + 1));
}

/**
 * Invented values that stay the same for the same original (a subscription keeps one amount, a
 * payment keeps the amount of its invoice). The label holds the order of first appearance, never the
 * original itself.
 */
export class Inventor {
  private readonly seen = new Map<string, number>();
  constructor(private readonly name: string) {}

  amount(group: string, original: string, min: number, max: number): number {
    const key = `${group}|${original}`;
    let v = this.seen.get(key);
    if (v === undefined) {
      // Never the original by chance.
      let attempt = 0;
      do v = inventInt(`${this.name}|${this.seen.size + 1}|${attempt++}`, min, max);
      while (String(v) === original);
      this.seen.set(key, v);
    }
    return v;
  }
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/**
 * Other days in the same month, in the same order: invoices stay before their payments and every
 * date stays in its period. The first day of the year and the last day of a month are bookkeeping
 * dates (opening balance, depreciation) and stay.
 */
export function inventDates(name: string, dates: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  const perMonth = new Map<string, string[]>();
  for (const d of [...new Set(dates)].sort()) {
    const month = d.slice(0, 7);
    const last = daysInMonth(Number(d.slice(0, 4)), Number(d.slice(5, 7)));
    if (d.endsWith('-01-01') || Number(d.slice(8)) === last) out.set(d, d);
    else perMonth.set(month, [...(perMonth.get(month) ?? []), d]);
  }
  for (const [month, days] of perMonth) {
    const last = daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5, 7)));
    // Days 2 up to the day before the last, in an invented order; the first ones are used.
    const pool = Array.from({ length: last - 2 }, (_, i) => i + 2)
      .map((day) => ({ day, rank: inventInt(`${name}|${month}|${day}`, 0, 2 ** 40) }))
      .sort((a, b) => a.rank - b.rank)
      .slice(0, days.length)
      .map((x) => x.day)
      .sort((a, b) => a - b);
    if (pool.length !== days.length) throw new Error('too many days with bookings in one month');
    days.forEach((d, i) => out.set(d, `${month}-${String(pool[i]).padStart(2, '0')}`));
  }
  return out;
}
