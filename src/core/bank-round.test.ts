import { describe, expect, it } from 'vitest';
import { type RoundImport, bankBalanceOn, bankRoundCalendar, checkBalance, importConnection, compareWithLedger, ledgerAdvice, reminderDue, updatedThrough } from './bank-round';
import { BANK_GUIDES, bankOfIban, guideFor } from './bank-guides';

const file = (periodStart: string, periodEnd: string, openingBalanceCents: number | null, closingBalanceCents: number | null): RoundImport => ({ periodStart, periodEnd, openingBalanceCents, closingBalanceCents });

describe('updatedThrough', () => {
  it('is the last day of the files, or the confirmed day when that is later', () => {
    expect(updatedThrough([], null)).toBeNull();
    expect(updatedThrough([file('2026-11-01', '2026-11-30', 0, 0), file('2026-10-01', '2026-10-31', 0, 0)], null)).toBe('2026-11-30');
    expect(updatedThrough([file('2026-11-01', '2026-11-28', 0, 0)], '2026-12-05')).toBe('2026-12-05');
    expect(updatedThrough([file('2026-11-01', '2026-12-28', 0, 0)], '2026-12-05')).toBe('2026-12-28');
    expect(updatedThrough([], '2026-12-05')).toBe('2026-12-05');
  });

  it('does not count the day of the download, or later: that day was not over', () => {
    const december = file('2026-12-01', '2026-12-31', 0, 0);
    expect(updatedThrough([{ ...december, importedOn: '2026-12-29' }], null)).toBe('2026-12-28');
    expect(updatedThrough([{ ...december, importedOn: '2027-01-04' }], null)).toBe('2026-12-31');
  });

  it('a file from before the start only gives the balance on the start date, not that day itself', () => {
    expect(updatedThrough([{ ...file('2027-01-01', '2027-01-01', 600, 600), onlyBefore: true }], null)).toBe('2026-12-31');
  });
});

describe('checkBalance', () => {
  const october = file('2026-10-01', '2026-10-31', 1000, 1500);
  const november = file('2026-11-01', '2026-11-30', 1500, 1200);
  const december = file('2026-12-01', '2026-12-28', 1200, 1210);
  const days = [
    { date: '2026-10-05', cents: 500 },
    { date: '2026-11-10', cents: -300 },
    { date: '2026-12-28', cents: 10 },
  ];

  it('connects from the oldest opening balance to the last closing balance, in any order', () => {
    const ok = { status: 'ok', date: '2026-12-28', balanceCents: 1210 };
    expect(checkBalance([october, november, december], days)).toEqual(ok);
    expect(checkBalance([december, october, november], [...days].reverse())).toEqual(ok);
    // The same file again, and a file that overlaps.
    expect(checkBalance([october, november, november, december, file('2026-10-20', '2026-11-30', 1500, 1200)], days)).toEqual(ok);
  });

  it('points at the period that is missing', () => {
    expect(checkBalance([october, december], [days[0]!, days[2]!])).toEqual({ status: 'mismatch', from: '2026-10-31', to: '2026-11-30', differenceCents: -300 });
  });

  it('days without transactions between two files are not missing', () => {
    expect(checkBalance([october, file('2026-12-01', '2026-12-28', 1500, 1510)], [days[0]!, days[2]!])).toMatchObject({ status: 'ok', balanceCents: 1510 });
  });

  it('points at the last file when only its end does not fit, and at the overlap when a later file starts inside it', () => {
    expect(checkBalance([october, november], [days[0]!])).toEqual({ status: 'mismatch', from: '2026-11-01', to: '2026-11-30', differenceCents: -300 });
    expect(checkBalance([october, file('2026-10-20', '2026-11-30', 1400, 1200)], days)).toEqual({ status: 'mismatch', from: '2026-10-01', to: '2026-10-20', differenceCents: -100 });
  });

  it('a file that was downloaded earlier on the same last day does not disturb a later one', () => {
    // At noon there was one transaction on 28 December, in the evening two.
    const noon = file('2026-12-01', '2026-12-28', 1200, 1205);
    expect(checkBalance([october, november, noon, december], days)).toMatchObject({ status: 'ok', balanceCents: 1210 });
    expect(checkBalance([october, november, december, noon], days)).toMatchObject({ status: 'ok', balanceCents: 1210 });
  });

  it('several statements of one day connect with each other, in any order and next to one of the whole day', () => {
    const morning = file('2026-11-02', '2026-11-02', 100, 150);
    const evening = file('2026-11-02', '2026-11-02', 150, 170);
    const whole = file('2026-11-02', '2026-11-02', 100, 170);
    const next = file('2026-11-03', '2026-11-30', 170, 175);
    const stored = [{ date: '2026-11-02', cents: 70 }, { date: '2026-11-04', cents: 5 }];
    for (const list of [[morning, evening], [evening, morning], [evening, whole, morning], [whole, evening, morning]]) {
      expect(checkBalance(list, stored.slice(0, 1))).toEqual({ status: 'ok', date: '2026-11-02', balanceCents: 170 });
      expect(checkBalance([next, ...list], stored)).toEqual({ status: 'ok', date: '2026-11-30', balanceCents: 175 });
    }
    // Only the evening: the morning is missing.
    expect(checkBalance([file('2026-10-01', '2026-10-31', 0, 100), evening], [{ date: '2026-10-03', cents: 100 }, { date: '2026-11-02', cents: 20 }])).toMatchObject({ status: 'mismatch', differenceCents: 50 });
  });

  it('points at a file itself when the next one connects with it but not everything of it is stored', () => {
    const january = file('2026-01-01', '2026-01-31', 10_000, 20_000);
    const february = file('2026-02-01', '2026-02-28', 20_000, 25_000);
    expect(checkBalance([january, february], [{ date: '2026-01-05', cents: 8000 }, { date: '2026-02-03', cents: 5000 }])).toEqual({ status: 'mismatch', from: '2026-01-01', to: '2026-01-31', differenceCents: 2000 });
  });

  it('a copy of a file does not vouch for it: what is missing before it is named', () => {
    const quiet = file('2026-11-10', '2026-11-10', 2000, 2000);
    const expected = { status: 'mismatch', from: '2026-10-31', to: '2026-11-09', differenceCents: 500 };
    expect(checkBalance([october, quiet], [days[0]!])).toEqual(expected);
    expect(checkBalance([october, quiet, { ...quiet }], [days[0]!])).toEqual(expected);
  });

  it('is unknown without a file with balances', () => {
    expect(checkBalance([], days)).toEqual({ status: 'unknown' });
    expect(checkBalance([file('2026-10-01', '2026-10-31', null, null)], days)).toEqual({ status: 'unknown' });
    expect(checkBalance([file('2026-09-01', '2026-09-30', null, null), october], [{ date: '2026-09-04', cents: 7 }, ...days])).toMatchObject({ status: 'ok', balanceCents: 1500 });
  });
});

// The balance came back to an earlier value that day, so every file goes on from another one and each of their opening
// balances may be the start of the day (B281).
describe('files of the first day that all go on from each other (B281)', () => {
  const DAY = '2026-11-02';
  const part = (opening: number, closing: number, day = DAY) => file(day, day, opening, closing);
  const on = (...list: [string, number][]) => list.map(([date, cents]) => ({ date, cents }));
  const inAnyOrder = <T,>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((x, i) => inAnyOrder([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
  const [A, B] = [part(1000, 1050), part(1050, 1000)];
  const unclear = { status: 'unclear', date: DAY };
  const startUnclear = { code: 'day_start_unclear', message: expect.stringMatching(/2 november 2026.*niet te zien.*Vergelijk het saldo van de dag erna met je bank/) };
  type Days = ReturnType<typeof on>;
  const rounds = (files: RoundImport[], days: Days) => inAnyOrder(files).map((list) => checkBalance(list, days));
  const imports = (added: RoundImport, others: RoundImport[], days: Days) => inAnyOrder(others).map((list) => importConnection(added, list, days));

  it('a later file connects from one start and not from the other: it cannot be read, also over a csv without balances', () => {
    const csv = file('2026-11-03', '2026-11-05', null, null);
    const later = file('2026-11-06', '2026-11-30', 1050, 1050);
    // Everything is stored, or the 50 that came in on the first day is not: the files look the same from one of the starts.
    for (const first of [0, -50]) {
      const days = on([DAY, first], ['2026-11-04', 50]);
      for (const check of rounds([A, B, csv, later], days)) expect(check).toEqual(unclear);
      for (const w of imports(later, [A, B, csv], days)) expect(w).toEqual(startUnclear);
    }
  });

  it('a file that goes on from one of them on the day itself: it cannot be read', () => {
    const long = file(DAY, '2026-11-30', 1050, 1050);
    for (const check of rounds([A, B, long], on([DAY, 0]))) expect(check).toEqual(unclear);
    for (const w of imports(long, [A, B], on([DAY, 0]))) expect(w).toEqual(startUnclear);
    // The file that completes the ring, after the later one.
    for (const w of imports(B, [A, long], on([DAY, 0]))) expect(w).toEqual(startUnclear);
  });

  it('a file that overlaps another one of the ring: it cannot be read, and is no mismatch with an amount', () => {
    const later = file('2026-11-03', '2026-11-30', 970, 970);
    for (const check of rounds([A, B, part(1050, 970), later], on([DAY, -30]))) expect(check).toEqual(unclear);
    for (const w of imports(later, [A, B, part(1050, 970)], on([DAY, -30]))) expect(w).toEqual(startUnclear);
  });

  it('a ring on the next day too: it cannot be read', () => {
    const [C, D] = [part(1000, 1050, '2026-11-03'), part(1050, 1000, '2026-11-03')];
    const later = file('2026-11-04', '2026-11-30', 1000, 1000);
    for (const check of rounds([A, B, C, D, later], on([DAY, -50]))) expect(check).toEqual(unclear);
    for (const w of imports(later, [A, B, C, D], on([DAY, -50]))) expect(w).toEqual(startUnclear);
  });

  it.each([['two', [A, B]], ['three', [A, part(1050, 1020), part(1020, 1000)]]])('a ring of %s with a later file that opens at a balance of it: it cannot be read, also when only what went out is stored', (_n, ring) => {
    const later = file('2026-11-03', '2026-11-30', 1000, 1000);
    for (const cents of [0, -50, 50]) {
      for (const check of rounds([...ring, later], on([DAY, cents]))) expect(check).toEqual(unclear);
      for (const w of imports(later, ring, on([DAY, cents]))) expect(w).toEqual(startUnclear);
    }
  });

  it('without a later file and with everything stored every start connects, and the balance itself is not known', () => {
    for (const check of rounds([A, B], on([DAY, 0]))) expect(check).toEqual({ status: 'ok', date: DAY, balanceCents: null });
    for (const w of imports(B, [A], on([DAY, 0]))) expect(w).toBeNull();
    expect(bankBalanceOn([A, B], on([DAY, 0]), DAY)).toBeNull();
    for (const check of rounds([A, B], on([DAY, -50]))) expect(check).toEqual(unclear);
  });

  it('a third file that goes on from the ring, without a later file and with everything stored: one start connects and the other does not, so it cannot be read', () => {
    const files = [A, B, part(1000, 980)];
    for (const check of rounds(files, on([DAY, -20]))) expect(check).toEqual(unclear);
    for (const added of files) for (const w of imports(added, files.filter((f) => f !== added), on([DAY, -20]))) expect(w).toEqual(startUnclear);
  });

  it('with an earlier file there is one start, and what is missing has an amount again', () => {
    const before = file('2026-10-30', '2026-11-01', 1000, 1000);
    const later = file('2026-11-03', '2026-11-30', 1000, 1000);
    for (const check of rounds([before, A, B, later], on([DAY, 0]))) expect(check).toEqual({ status: 'ok', date: '2026-11-30', balanceCents: 1000 });
    for (const check of rounds([before, A, B, later], on([DAY, -50]))) expect(check).toMatchObject({ status: 'mismatch', differenceCents: 50 });
    for (const w of imports(later, [before, A, B], on([DAY, -50]))) expect(w).toMatchObject({ code: 'continuity_mismatch', differenceCents: 50 });
    expect(bankBalanceOn([A, B, before], on([DAY, 0]), DAY)).toBe(1000);
  });

  it('the oldest file next to two files of its last day: the one that goes on from nothing is named, in any order', () => {
    const days = on(['2026-11-03', 150]);
    const others = [part(1050, 1100, '2026-11-03'), file('2026-11-03', '2026-11-04', 1150, 1150)];
    for (const w of imports(file(DAY, '2026-11-03', 1000, 1050), others, days)) expect(w).toMatchObject({ code: 'continuity_mismatch', differenceCents: 150 });
    for (const w of imports(file(DAY, '2026-11-03', 1000, 1050), others, on([DAY, 50]))) expect(w).toMatchObject({ code: 'continuity_mismatch', differenceCents: 100 });
  });

  it('gives the same outcome in any order, and never says ok or an amount that is not right', () => {
    // A fixed seed (mulberry32), so every run has the same files.
    let seed = 11;
    const random = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const shuffle = <T,>(list: readonly T[]) => list.map((x) => ({ x, at: random(1e6) })).sort((a, b) => a.at - b.at).map(({ x }) => x);
    let rings = 0;
    for (let run = 0; run < 1500; run++) {
      let balance = 1000;
      const files: RoundImport[] = [];
      const days: Days = [];
      for (const day of ['2026-11-02', '2026-11-03', '2026-11-04'].slice(0, 1 + random(3))) {
        const start = balance;
        for (let n = 1 + random(4); n > 0; n--) {
          const next = n === 1 && random(3) > 0 ? start : balance + (random(5) - 2) * 10;
          files.push(part(balance, next, day));
          // A copy, or a file that overlaps.
          if (random(6) === 0) files.push(part(balance, next, day));
          if (random(6) === 0) files.push(part(files.at(-1)!.openingBalanceCents!, balance, day));
          balance = next;
        }
        days.push({ date: day, cents: balance - start });
      }
      // One that goes on from a file of the first day.
      if (random(4) === 0) files.push(file(DAY, '2026-11-30', files[0]!.closingBalanceCents!, balance));
      const last = file('2026-11-05', '2026-11-30', balance, balance);
      files.push(last);
      const missing = (random(3) - 1) * 10;
      days[random(days.length)]!.cents -= missing;
      const check = checkBalance(files, days);
      const warning = importConnection(last, files.slice(0, -1), days);
      if (check.status === 'unclear') rings++;
      if (missing !== 0) expect(check.status).not.toBe('ok');
      else expect(check.status).not.toBe('mismatch');
      for (let order = 0; order < 4; order++) {
        expect(checkBalance(shuffle(files), days)).toEqual(check);
        expect(importConnection(last, shuffle(files.slice(0, -1)), days)).toEqual(warning);
      }
    }
    expect(rings).toBeGreaterThan(200);
  });
});

describe('bankBalanceOn', () => {
  const october = file('2026-10-01', '2026-10-31', 1000, 1500);
  const november = file('2026-11-01', '2026-11-30', 1500, 1200);
  const december = file('2026-12-01', '2026-12-28', 1200, 1210);
  const days = [
    { date: '2026-10-05', cents: 500 },
    { date: '2026-11-10', cents: -300 },
    { date: '2026-12-28', cents: 10 },
  ];

  it('gives the balance at the end of a day, from the day before the first file through the last day of the last one', () => {
    const on = (date: string) => bankBalanceOn([november, october, december], days, date);
    expect(['2026-09-30', '2026-10-01', '2026-10-05', '2026-10-31', '2026-11-30', '2026-12-28'].map(on)).toEqual([1000, 1000, 1500, 1500, 1200, 1210]);
    expect(on('2026-09-29')).toBeNull();
    expect(on('2026-12-29')).toBeNull();
  });

  it('is unknown from where the files do not connect, and still known before that', () => {
    // November is missing.
    const gap = [october, december];
    const stored = [days[0]!, days[2]!];
    expect(bankBalanceOn(gap, stored, '2026-10-31')).toBe(1500);
    for (const date of ['2026-11-01', '2026-11-30', '2026-12-28']) expect(bankBalanceOn(gap, stored, date), date).toBeNull();
    // Not everything of November is stored: known through October.
    expect(bankBalanceOn([october, november], [days[0]!], '2026-10-31')).toBe(1500);
    expect(bankBalanceOn([october, november], [days[0]!], '2026-11-01')).toBeNull();
    // Of the first file itself: only the balance it opens with.
    expect(bankBalanceOn([october], [], '2026-09-30')).toBe(1000);
    expect(bankBalanceOn([october], [], '2026-10-01')).toBeNull();
  });

  it('a gap after a file of one day leaves that day known', () => {
    const day = file('2026-10-31', '2026-10-31', 1000, 1500);
    expect(bankBalanceOn([day, december], [{ date: '2026-10-31', cents: 500 }], '2026-10-31')).toBe(1500);
    expect(bankBalanceOn([day, december], [{ date: '2026-10-31', cents: 500 }], '2026-11-01')).toBeNull();
    // Not everything of that day is stored.
    expect(bankBalanceOn([day], [], '2026-10-31')).toBeNull();
  });

  it('days without a file in between are known when the balances connect', () => {
    expect(bankBalanceOn([october, file('2026-12-01', '2026-12-28', 1500, 1510)], [days[0]!, days[2]!], '2026-11-15')).toBe(1500);
  });

  it('a file that opens where another one ends does not vouch for what is before it', () => {
    // The payment of 10 February is stored twice. The file from 15 April goes on from the first one, on a day without
    // transactions, so its opening balance is not compared: the first file is only proven up to the file of February.
    const first = file('2026-01-01', '2026-04-15', 100_000, 97_500);
    const february = file('2026-02-01', '2026-02-28', 100_000, 97_500);
    const next = file('2026-04-15', '2026-06-30', 97_500, 107_500);
    const stored = [{ date: '2026-02-10', cents: -5000 }, { date: '2026-05-20', cents: 10_000 }];
    expect(checkBalance([first, february, next], stored)).toEqual({ status: 'mismatch', from: '2026-02-01', to: '2026-06-30', differenceCents: 2500 });
    expect(bankBalanceOn([first, february, next], stored, '2026-01-31')).toBe(100_000);
    for (const date of ['2026-02-01', '2026-03-31', '2026-04-14', '2026-06-30']) expect(bankBalanceOn([first, february, next], stored, date), date).toBeNull();
    // Without the file of February only the balance the first file opens with is sure.
    expect(checkBalance([first, next], stored)).toEqual({ status: 'mismatch', from: '2026-01-01', to: '2026-06-30', differenceCents: 2500 });
    expect(bankBalanceOn([first, next], stored, '2025-12-31')).toBe(100_000);
    expect(bankBalanceOn([first, next], stored, '2026-03-31')).toBeNull();
    // The same for a transaction that is missing.
    expect(bankBalanceOn([first, next], [{ date: '2026-05-20', cents: 10_000 }], '2026-03-31')).toBeNull();
    // With the right transactions the same files connect, and the balance is known on every day.
    const right = [{ date: '2026-02-10', cents: -2500 }, { date: '2026-05-20', cents: 10_000 }];
    expect(['2026-03-31', '2026-04-15', '2026-06-30'].map((date) => bankBalanceOn([first, february, next], right, date))).toEqual([97_500, 97_500, 107_500]);
    // Something missing after the file that goes on leaves everything before it known.
    expect(checkBalance([first, next], [right[0]!])).toEqual({ status: 'mismatch', from: '2026-04-15', to: '2026-06-30', differenceCents: 10_000 });
    expect(bankBalanceOn([first, next], [right[0]!], '2026-03-31')).toBe(97_500);
  });

  it('a file inside another one narrows down where something is wrong', () => {
    // Something of March is missing; the file of February shows that January is right.
    const quarter = file('2026-01-01', '2026-03-31', 1000, 1300);
    const february = file('2026-02-01', '2026-02-28', 1100, 1100);
    const stored = [{ date: '2026-01-10', cents: 100 }];
    expect(checkBalance([quarter, february], stored)).toEqual({ status: 'mismatch', from: '2026-02-01', to: '2026-03-31', differenceCents: 200 });
    expect(bankBalanceOn([quarter, february], stored, '2026-01-31')).toBe(1100);
    expect(bankBalanceOn([quarter, february], stored, '2026-02-01')).toBeNull();
  });

  it('is unknown without a file with balances', () => {
    expect(bankBalanceOn([], days, '2026-10-31')).toBeNull();
    expect(bankBalanceOn([file('2026-10-01', '2026-10-31', null, null)], days, '2026-10-31')).toBeNull();
  });
});

describe('compareWithLedger', () => {
  const imports = [file('2026-01-01', '2026-01-31', 10_000, 12_500)];
  const days = [
    { date: '2026-01-05', cents: 3000, unbookedCents: 0 },
    { date: '2026-01-20', cents: -500, unbookedCents: 0 },
  ];
  const booked = [{ date: '2026-01-05', cents: 3000 }, { date: '2026-01-20', cents: -500 }];
  const opening = { date: '2026-01-01', cents: 10_000 };
  const base = { imports, days, ledger: [...booked, opening], date: '2026-01-31', startedOn: '2026-01-01' };

  it('agrees with a right opening balance, on every day', () => {
    expect(compareWithLedger(base)).toEqual({ date: '2026-01-31', bankCents: 12_500, ledgerCents: 12_500, unbookedCents: 0, differenceCents: 0, since: null, firstDay: null });
    expect(compareWithLedger({ ...base, date: '2026-01-05' })).toMatchObject({ bankCents: 13_000, ledgerCents: 13_000, differenceCents: 0 });
  });

  it('without an opening balance the difference is there from the first day', () => {
    expect(compareWithLedger({ ...base, ledger: booked, startedOn: null })).toEqual({ date: '2026-01-31', bankCents: 12_500, ledgerCents: 2500, unbookedCents: 0, differenceCents: 10_000, since: 'start', firstDay: '2026-01-01' });
  });

  it('what is not booked yet is no difference', () => {
    const open = days.map((d) => ({ ...d, unbookedCents: d.cents }));
    expect(compareWithLedger({ ...base, days: open, ledger: [opening] })).toMatchObject({ ledgerCents: 10_000, unbookedCents: 2500, differenceCents: 0 });
    // Only up to the day itself.
    expect(compareWithLedger({ ...base, days: open, ledger: [opening], date: '2026-01-05' })).toMatchObject({ unbookedCents: 3000, differenceCents: 0 });
  });

  it('a transaction from before the opening balance is in that balance, booked or not', () => {
    const december = { date: '2025-12-10', cents: 400, unbookedCents: 400 };
    const input = { ...base, imports: [file('2025-12-01', '2026-01-31', 9600, 12_500)], days: [december, ...days] };
    expect(compareWithLedger(input)).toMatchObject({ unbookedCents: 0, differenceCents: 0 });
    // A wrong opening balance shows from the day it was booked, not from the first file.
    expect(compareWithLedger({ ...input, ledger: [...booked, { ...opening, cents: 9000 }] })).toMatchObject({ differenceCents: 1000, since: 'start', firstDay: '2026-01-01' });
  });

  it('tells a difference that arose later from one at the start', () => {
    expect(compareWithLedger({ ...base, ledger: [...booked, opening, { date: '2026-01-20', cents: -500 }] })).toMatchObject({ differenceCents: 500, since: 'later', firstDay: '2026-01-01' });
  });

  it('says nothing about a day that a later file does not prove, even when the ledger has the same mistake', () => {
    // Stored twice and booked twice: the ledger agrees with what is stored, not with the bank.
    const imports = [file('2026-01-01', '2026-04-15', 100_000, 97_500), file('2026-04-15', '2026-06-30', 97_500, 107_500)];
    const days = [{ date: '2026-02-10', cents: -5000, unbookedCents: 0 }, { date: '2026-05-20', cents: 10_000, unbookedCents: 0 }];
    const ledger = [{ date: '2026-01-01', cents: 100_000 }, { date: '2026-02-10', cents: -5000 }, { date: '2026-05-20', cents: 10_000 }];
    expect(compareWithLedger({ imports, days, ledger, date: '2026-03-31', startedOn: '2026-01-01' })).toMatchObject({ bankCents: null, differenceCents: null, since: null });
  });

  describe('after the last file, as far as the user confirmed that there was nothing more (B219)', () => {
    const on = (date: string, over: Partial<Parameters<typeof compareWithLedger>[0]> = {}) => compareWithLedger({ ...base, confirmedThrough: '2026-03-31', date, ...over });
    const unknown = { bankCents: null, differenceCents: null, since: null, firstDay: null };

    it('the last closing balance counts up to and including the confirmed day, and the outcome says after which day that is', () => {
      for (const date of ['2026-02-01', '2026-03-30', '2026-03-31']) {
        expect(on(date), date).toEqual({ date, bankCents: 12_500, ledgerCents: 12_500, unbookedCents: 0, differenceCents: 0, since: null, firstDay: null, confirmedAfter: '2026-01-31' });
      }
      expect(on('2026-04-01')).toMatchObject(unknown);
      expect(on('2026-04-01').confirmedAfter).toBeUndefined();
      // A day of the files themselves does not need it.
      for (const date of ['2026-01-05', '2026-01-31']) expect(on(date).confirmedAfter, date).toBeUndefined();
    });

    it('a difference on the last day of the files is still one on the confirmed day', () => {
      const start = { ledger: booked, startedOn: null };
      expect(on('2026-03-31', start)).toMatchObject({ bankCents: 12_500, differenceCents: 10_000, since: 'start', firstDay: '2026-01-01', confirmedAfter: '2026-01-31' });
      const twice = { ledger: [...booked, opening, { date: '2026-01-20', cents: -500 }] };
      expect(on('2026-03-31', twice)).toMatchObject({ differenceCents: 500, since: 'later', confirmedAfter: '2026-01-31' });
    });

    it('is unknown without a confirmation, or with one from before the day', () => {
      for (const confirmedThrough of [undefined, null, '2026-01-20', '2026-01-31', '2026-03-30']) expect(on('2026-03-31', { confirmedThrough }), String(confirmedThrough)).toMatchObject(unknown);
    });

    it('is unknown when a transaction is stored after the last file with a balance', () => {
      const later = { days: [...days, { date: '2026-02-10', cents: -100, unbookedCents: -100 }] };
      expect(on('2026-03-31', later)).toMatchObject(unknown);
      // Also on a day before it, and when what came in and went out is equal.
      expect(on('2026-02-05', later)).toMatchObject(unknown);
      expect(on('2026-03-31', { days: [...days, { date: '2026-02-10', cents: 0, unbookedCents: 0 }] })).toMatchObject(unknown);
    });

    it('is unknown when the last file has no balance, when the files do not connect or the first day is unclear', () => {
      expect(on('2026-03-31', { imports: [...imports, file('2026-02-01', '2026-02-20', null, null)] })).toMatchObject(unknown);
      expect(on('2026-03-31', { imports: [...imports, file('2026-02-10', '2026-02-20', 12_000, 12_000)] })).toMatchObject(unknown);
      expect(on('2026-03-31', { days: [days[0]!] })).toMatchObject(unknown);
      const ring = [file('2026-01-31', '2026-01-31', 1000, 1050), file('2026-01-31', '2026-01-31', 1050, 1000)];
      expect(on('2026-03-31', { imports: ring, days: [{ date: '2026-01-31', cents: 0, unbookedCents: 0 }] })).toMatchObject(unknown);
    });
  });

  it('without a balance of the bank there is only the ledger', () => {
    expect(compareWithLedger({ ...base, imports: [] })).toEqual({ date: '2026-01-31', bankCents: null, ledgerCents: 12_500, unbookedCents: 0, differenceCents: null, since: null, firstDay: null });
  });
});

// Two files that each hold a part of the same day (B246). A payment that is equal to one of the other file is taken for
// the same one when it is read, and is then missing from what is stored. The closing balance of the first file still fits.
describe('files that each hold a part of a day', () => {
  const DAY = '2026-11-02';
  const part = (opening: number, closing: number) => file(DAY, DAY, opening, closing);
  const stored = (...cents: number[]) => [{ date: DAY, cents: cents.reduce((a, c) => a + c, 0) }];
  const morning = part(1000, 950);
  const evening = part(950, 900);

  it('a payment that is missing does not show on the day itself, and does with a file of a later day', () => {
    const later = file('2026-11-03', '2026-11-30', 900, 900);
    for (const parts of [[morning, evening], [evening, morning]]) {
      expect(checkBalance(parts, stored(-50))).toEqual({ status: 'ok', date: DAY, balanceCents: 950 });
      expect(checkBalance([...parts, later], stored(-50))).toEqual({ status: 'mismatch', from: DAY, to: DAY, differenceCents: -50 });
      expect(checkBalance([...parts, later], stored(-50, -50))).toEqual({ status: 'ok', date: '2026-11-30', balanceCents: 900 });
    }
  });

  it('once a later file shows that something is missing, the day itself is no longer known', () => {
    const later = file('2026-11-03', '2026-11-30', 900, 900);
    const days = stored(-50);
    const ledger = [{ date: '2026-01-01', cents: 1000 }, ...days];
    const compare = (imports: RoundImport[], date: string) => compareWithLedger({ imports, days: [{ ...days[0]!, unbookedCents: 0 }], ledger, date, startedOn: '2026-01-01' });
    for (const files of [[morning, evening, later], [later, evening, morning]]) {
      expect(bankBalanceOn(files, days, DAY)).toBeNull();
      expect(compare(files, DAY)).toMatchObject({ bankCents: null, ledgerCents: 950, differenceCents: null, since: null });
      // The morning opened with the balance of the day before.
      expect(bankBalanceOn(files, days, '2026-11-01')).toBe(1000);
    }
    // Everything stored: the day is known.
    expect(bankBalanceOn([morning, evening, later], stored(-50, -50), DAY)).toBe(900);
    // A later file that none of that day goes on to: the gap is after the day.
    expect(bankBalanceOn([morning, file('2026-11-10', '2026-11-30', 900, 900)], days, DAY)).toBe(950);
  });

  it('a day before a gap stays known when the file that the later one goes on from ends with what is stored', () => {
    // A file without balances has a payment of 5 February, and what came in on 8 February is missing.
    const january = file('2026-01-01', '2026-01-31', 1000, 900);
    const csv = file('2026-02-01', '2026-02-06', null, null);
    const later = file('2026-02-11', '2026-02-28', 900, 900);
    const days = [{ date: '2026-01-10', cents: -100 }, { date: '2026-02-05', cents: -50 }];
    for (const files of [[january, csv, later], [later, csv, january]]) {
      expect(checkBalance(files, days)).toEqual({ status: 'mismatch', from: '2026-01-31', to: '2026-02-10', differenceCents: 50 });
      expect(['2026-01-09', '2026-01-15', '2026-01-31', '2026-02-01'].map((date) => bankBalanceOn(files, days, date))).toEqual([1000, 900, 900, null]);
    }
  });

  describe('a day in parts before a gap (B246)', () => {
    const [first, second] = [file('2026-03-10', '2026-03-10', 1000, 950), file('2026-03-10', '2026-03-10', 950, 900)];
    const csv = file('2026-03-11', '2026-03-16', null, null);
    const next = (opening: number) => file('2026-03-21', '2026-03-31', opening, opening);
    const skipped = { date: '2026-03-10', cents: -50 };
    const inAnyOrder = <T,>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((x, i) => inAnyOrder([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));

    it.each([
      ['money that came in later in a file without balances', [csv, next(950)], [{ date: '2026-03-15', cents: 50 }]],
      ['money that went out later in a file without balances', [csv, next(850)], [{ date: '2026-03-15', cents: -50 }]],
      ['a next file that opens with another balance', [next(700)], []],
      ['a next file that opens where the day ended', [next(900)], []],
    ])('a part that ends with another balance than what is stored, and that no other part goes on from, leaves the day unknown: %s', (_name, later, more) => {
      for (const files of inAnyOrder([first, second, ...later])) {
        const on = (date: string) => bankBalanceOn(files, [skipped, ...more], date);
        // The first part opened with the balance of the day before.
        expect(['2026-03-09', '2026-03-10', '2026-03-11'].map(on)).toEqual([1000, null, null]);
      }
    });

    it('with everything stored the day is known, whatever the next file opens with', () => {
      const all = [{ date: '2026-03-10', cents: -100 }];
      for (const files of inAnyOrder([first, second, next(700)])) {
        expect(['2026-03-09', '2026-03-10', '2026-03-11'].map((date) => bankBalanceOn(files, all, date))).toEqual([1000, 900, null]);
      }
    });
  });

  describe('after the last file, on the confirmation that nothing came after it (B219)', () => {
    const on = (files: RoundImport[], cents: number[], date = '2026-12-31') =>
      compareWithLedger({
        imports: files,
        days: [{ ...stored(...cents)[0]!, unbookedCents: 0 }],
        ledger: [{ date: '2026-01-01', cents: 1000 }, ...stored(...cents)],
        date,
        startedOn: '2026-01-01',
        confirmedThrough: '2026-12-31',
      });
    const unknown = { bankCents: null, differenceCents: null, since: null, firstDay: null };

    it('a part that ends with another balance than what is stored, and that no other part goes on from, leaves it unknown', () => {
      for (const files of [[morning, evening], [evening, morning], [morning, evening, { ...evening }]]) {
        expect(on(files, [-50])).toMatchObject(unknown);
        expect(on(files, [-50]).confirmedAfter).toBeUndefined();
        // The day itself is as it was: a balance cannot show whether it is from halfway the day (B246).
        expect(on(files, [-50], DAY)).toMatchObject({ bankCents: 950, differenceCents: 0 });
      }
    });

    it('two parts of which everything is stored still count up to the confirmed day', () => {
      for (const files of [[morning, evening], [evening, morning]]) expect(on(files, [-50, -50])).toMatchObject({ bankCents: 900, differenceCents: 0, confirmedAfter: DAY });
    });

    it('three parts: the last one decides', () => {
      const night = part(900, 850);
      expect(on([morning, evening, night], [-50, -50, -50])).toMatchObject({ bankCents: 850, confirmedAfter: DAY });
      // The second and the third payment are skipped.
      expect(on([morning, evening, night], [-50])).toMatchObject(unknown);
    });
  });

  it('two different amounts, or everything stored, connect', () => {
    expect(checkBalance([morning, part(950, 880)], stored(-50, -70))).toEqual({ status: 'ok', date: DAY, balanceCents: 880 });
    expect(checkBalance([morning, evening], stored(-50, -50))).toEqual({ status: 'ok', date: DAY, balanceCents: 900 });
  });

  it('a balance that comes back to an earlier value of the day: complete files connect', () => {
    // 1,000 -> 1,030 -> 980 -> 1,030: the whole day, and the statement of only the second transaction.
    const files = [part(100_000, 103_000), part(103_000, 98_000)];
    const days = stored(3000, -5000, 5000);
    for (const list of [files, [...files].reverse()]) {
      expect(checkBalance(list, days)).toEqual({ status: 'ok', date: DAY, balanceCents: 103_000 });
      expect(bankBalanceOn(list, days, DAY)).toBe(103_000);
      const ledger = [{ date: '2026-01-01', cents: 100_000 }, ...days];
      expect(compareWithLedger({ imports: list, days: [{ ...days[0]!, unbookedCents: 0 }], ledger, date: DAY, startedOn: '2026-01-01' })).toMatchObject({ bankCents: 103_000, differenceCents: 0 });
    }
  });
});

describe('ledgerAdvice', () => {
  it('points at the opening balance as long as that can be filled in', () => {
    const advice = ledgerAdvice({ since: 'start', firstDay: '2026-01-01', startedOn: null });
    expect(advice).toContain('op 1 januari 2026 al');
    expect(advice).toContain('Instellingen, Boekhouding importeren');
  });

  it('says that a starting balance cannot be changed any more, and asks for earlier files when they can be missing', () => {
    const atStart = ledgerAdvice({ since: 'start', firstDay: '2026-01-01', startedOn: '2026-01-01' });
    expect(atStart).toContain('kan niet meer worden gewijzigd in de app');
    expect(atStart).not.toMatch(/Instellingen|bankbestanden/);
    const afterStart = ledgerAdvice({ since: 'start', firstDay: '2026-02-01', startedOn: '2026-01-01' });
    expect(afterStart).toContain('kan niet meer worden gewijzigd in de app');
    expect(afterStart).toContain('Lees eerst de eerdere bankbestanden in');
  });

  it('later: look for a double transaction', () => {
    expect(ledgerAdvice({ since: 'later', firstDay: '2026-01-01', startedOn: null })).toMatch(/1 januari 2026 klopte het nog.*dubbel/);
  });
});

describe('reminderDue', () => {
  const due = (through: string | null, reminder: 'monthly' | 'quarterly' | 'off', today: string) => reminderDue({ updatedThrough: through, reminder, today });

  it('monthly: as soon as the month before is not complete', () => {
    expect(due('2026-11-29', 'monthly', '2026-12-29')).toEqual({ through: '2026-11-30', quarter: null });
    expect(due('2026-11-30', 'monthly', '2026-12-29')).toBeNull();
    expect(due('2026-12-03', 'monthly', '2026-12-31')).toBeNull();
    expect(due('2026-12-03', 'monthly', '2027-01-01')).toEqual({ through: '2026-12-31', quarter: { year: 2026, quarter: 4 } });
  });

  it('names the quarter as long as that is not complete', () => {
    expect(due('2026-09-15', 'monthly', '2026-12-02')).toEqual({ through: '2026-11-30', quarter: { year: 2026, quarter: 3 } });
    expect(due('2026-10-15', 'monthly', '2026-12-02')).toEqual({ through: '2026-11-30', quarter: null });
  });

  it('quarterly: only when the quarter before is not complete', () => {
    expect(due('2026-10-02', 'quarterly', '2026-12-29')).toBeNull();
    expect(due('2026-09-29', 'quarterly', '2026-12-29')).toEqual({ through: '2026-09-30', quarter: { year: 2026, quarter: 3 } });
    expect(due('2026-12-30', 'quarterly', '2027-02-01')).toEqual({ through: '2026-12-31', quarter: { year: 2026, quarter: 4 } });
  });

  it('never when it is off, and not for an account without a file', () => {
    expect(due('2020-01-01', 'off', '2026-12-29')).toBeNull();
    expect(due(null, 'monthly', '2026-12-29')).toBeNull();
  });
});

describe('bank guides', () => {
  it('recognises the bank from the IBAN', () => {
    expect(bankOfIban('NL02ABNA0123456789')).toBe('abnamro');
    expect(bankOfIban('nl20 ingb 0001 2345 67')).toBe('ing');
    expect(bankOfIban('NL13TEST0123456789')).toBeNull();
    // The letters are a bank code only in a Dutch IBAN.
    expect(bankOfIban('GB33INGB20201555555555')).toBeNull();
    expect(bankOfIban('')).toBeNull();
  });

  it('every guide fills in the first day, and has a safe link to the bank', () => {
    for (const id of [...Object.keys(BANK_GUIDES), null] as Parameters<typeof guideFor>[0][]) {
      const g = guideFor(id, '2026-12-03');
      expect(g.steps.length).toBeGreaterThan(1);
      expect(g.steps.join(' ')).not.toMatch(/[{}]/);
      if (g.url) expect(g.url).toMatch(/^https:\/\//);
      expect(g.steps.join(' '), String(id)).toContain('3 december 2026');
      expect(guideFor(id, null).steps.join(' ')).not.toMatch(/[{}]|null/);
    }
  });
});

describe('bankRoundCalendar', () => {
  const ics = (reminder: 'monthly' | 'quarterly', today: string) => bankRoundCalendar({ reminder, today, url: 'https://boek.example.nl/bank/bijwerken', uid: 'abc@daelder', stamp: new Date('2026-12-29T10:00:00Z') });

  it('repeats on the first of every month, from the next one', () => {
    const text = ics('monthly', '2026-12-29');
    expect(text).toContain('DTSTART;VALUE=DATE:20270101\r\n');
    expect(text).toContain('RRULE:FREQ=MONTHLY;BYMONTHDAY=1\r\n');
    expect(text).toContain('DTSTAMP:20261229T100000Z\r\n');
    expect(text).toContain('URL:https://boek.example.nl/bank/bijwerken\r\n');
    expect(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    for (const line of text.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  });

  it('or on the first day after every quarter', () => {
    expect(ics('quarterly', '2026-12-29')).toContain('DTSTART;VALUE=DATE:20270101\r\nRRULE:FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=1\r\n');
    expect(ics('quarterly', '2027-01-01')).toContain('DTSTART;VALUE=DATE:20270401\r\n');
  });

  it('folds a long address', () => {
    const url = `https://boek.example.nl/${'a'.repeat(200)}`;
    const text = bankRoundCalendar({ reminder: 'monthly', today: '2026-12-29', url, uid: 'x', stamp: new Date(0) });
    expect(text.replace(/\r\n /g, '')).toContain(`URL:${url}\r\n`);
    for (const line of text.split('\r\n')) expect(line.length).toBeLessThanOrEqual(75);
  });
});
