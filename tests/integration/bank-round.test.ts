import '../helpers/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCamt053 } from '../../src/core/camt053';
import { addDays } from '../../src/core/sales-invoice';
import { today } from '../../src/core/today';
import { createZip } from '../../src/lib/zip';
import { bookBankTransaction, createBankAccount, createBookingRule, importBankAccounts, importBankFile, listBankAccounts, listBankTransactions, updateBankAccount } from '../../src/services/bank';
import { confirmBankUpToDate, dueBankAccounts, getBankRound } from '../../src/services/bank-round';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { type Ctx } from '../../src/services/context';
import { readDocument } from '../../src/services/documents';
import { getPeriodStatus } from '../../src/services/reports';
import { bunqCsv, ingCsv } from '../helpers/bank';
import { camtBytes, dailyFiles } from '../helpers/camt';
import { asOwner, createTenant } from '../helpers/db';
import { importAuditfile } from '../helpers/ledger-import';
import { startWith } from '../helpers/opening-balance';

// PLAN.md fase 23: the zip of a bank, a file with several accounts, and the round itself. Invented data only.
const A = 'NL02ABNA0123456789';
const B = 'NL13TEST0123456789';
const DAYS = [
  { date: '2026-11-02', amountCents: 12100, name: 'Klant Alfa' },
  { date: '2026-11-05', amountCents: -2500, name: 'Cloudhost Noord' },
  { date: '2026-11-30', amountCents: 999, name: 'Klant Beta' },
];
const month = (account: string, from: string, to: string, openingCents: number, txs: typeof DAYS) => camtBytes({ account, from, to, openingCents, txs });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T11:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the zip of a bank (B217, B218)', () => {
  it('imports a file per day as one import and keeps the zip', async () => {
    const T = await createTenant('Zip per dag');
    const zip = createZip([...dailyFiles(A, 100_000, DAYS), { name: '__MACOSX/._CAMT053.xml', data: new Uint8Array([1]) }, { name: 'leesmij.pdf', data: new Uint8Array([1]) }]);
    const r = await importBankFile(T.ctx, { filename: 'abn.zip', bytes: zip });
    expect(r).toMatchObject({ format: 'camt053', bankAccountCreated: true, periodStart: '2026-11-02', periodEnd: '2026-11-30', insertedCount: 3, warnings: [] });
    const { meta, bytes } = await readDocument(T.ctx, r.documentId);
    expect(meta).toMatchObject({ kind: 'bank_file', mimeType: 'application/zip', originalFilename: 'abn.zip' });
    expect(Buffer.from(bytes).equals(Buffer.from(zip))).toBe(true);
    // The same transactions from one unpacked file are all known.
    const [first] = dailyFiles(A, 100_000, DAYS);
    expect(await importBankFile(T.ctx, { filename: 'dag.xml', bytes: first!.data })).toMatchObject({ insertedCount: 0, duplicateCount: 1, warnings: [] });
  });

  it('imports nothing when a file is broken, a day is missing or there is no bank file in it', async () => {
    const T = await createTenant('Zip kapot');
    const daily = dailyFiles(A, 100_000, DAYS);
    await expect(importBankAccounts(T.ctx, { filename: 'x.zip', bytes: createZip([daily[0]!, { name: 'kapot.xml', data: new TextEncoder().encode('<Document>') }]) })).rejects.toThrow(/^kapot\.xml: /);
    await expect(importBankAccounts(T.ctx, { filename: 'x.zip', bytes: createZip([daily[0]!, daily[2]!]) })).rejects.toThrow(/sluit niet aan/);
    await expect(importBankAccounts(T.ctx, { filename: 'x.zip', bytes: createZip([{ name: 'foto.jpg', data: new Uint8Array(3) }]) })).rejects.toThrow(/geen bankbestand/);
    await expect(importBankAccounts(T.ctx, { filename: 'x.zip', bytes: createZip([daily[0]!, { name: 'meer.zip', data: createZip(daily) }]) })).rejects.toThrow(/nog een zip/);
    await expect(importBankAccounts(T.ctx, { filename: 'x.zip', bytes: createZip(daily).slice(0, -5) })).rejects.toThrow(/beschadigd/);
    expect((await listBankAccounts(T.ctx)).items).toEqual([]);
    expect((await asOwner('select 1 from documents where administration_id = $1', [T.administrationId])).rowCount).toBe(0);
  });

  it('imports every account on its own; what is wrong with one does not stop the other', async () => {
    const T = await createTenant('Zip meer rekeningen');
    const zip = createZip([...dailyFiles(A, 0, DAYS), { name: 'b.xml', data: month(B, '2026-11-01', '2026-11-30', 500, [DAYS[0]!]) }]);
    const b = await createBankAccount(T.ctx, { iban: B, name: 'Oud' });
    await updateBankAccount(T.ctx, { id: b.id, archived: true });
    const items = await importBankAccounts(T.ctx, { filename: 'alles.zip', bytes: zip });
    expect(items.map((i) => [i.iban, i.result?.insertedCount ?? null, i.error])).toEqual([[A, 3, null], [B, null, 'Deze bankrekening is gearchiveerd.']]);
    await updateBankAccount(T.ctx, { id: b.id, archived: false });
    // Again: the first account has everything, the second one comes in; both point to the same stored zip.
    const again = await importBankAccounts(T.ctx, { filename: 'alles.zip', bytes: zip });
    expect(again.map((i) => [i.result?.insertedCount, i.result?.duplicateCount])).toEqual([[0, 3], [1, 0]]);
    expect(new Set(again.map((i) => i.result?.documentId)).size).toBe(1);
  });

  it('one account per call takes its own statement', async () => {
    const T = await createTenant('Een per keer');
    const xml = camtBytes({ account: B, from: '2026-11-01', to: '2026-11-30', openingCents: 0, txs: [DAYS[0]!] }, { account: A, from: '2026-11-01', to: '2026-11-30', openingCents: 0, txs: DAYS });
    await expect(importBankFile(T.ctx, { filename: 'x.xml', bytes: xml })).rejects.toThrow(/2 rekeningen: NL02ABNA0123456789, NL13TEST0123456789/);
    const a = await createBankAccount(T.ctx, { iban: A, name: 'A' });
    const other = await createBankAccount(T.ctx, { iban: 'NL37INGB0999999902', name: 'C' });
    expect(await importBankFile(T.ctx, { filename: 'x.xml', bytes: xml, bankAccountId: a.id })).toMatchObject({ bankAccountId: a.id, insertedCount: 3 });
    await expect(importBankFile(T.ctx, { filename: 'x.xml', bytes: xml, bankAccountId: other.id })).rejects.toThrow(/niet bij NL37INGB0999999902/);
  });
});

describe('the round', () => {
  it('says until when, how to get the rest, what is missing and what has a proposal', async () => {
    const T = await createTenant('Rondje');
    expect(await getBankRound(T.ctx)).toEqual({ items: [] });
    const october = month(A, '2026-10-01', '2026-10-31', 1000, [{ date: '2026-10-05', amountCents: 500, name: 'Klant' }]);
    const november = month(A, '2026-11-01', '2026-11-30', 1500, [{ date: '2026-11-10', amountCents: -300, name: 'Cloudhost Noord' }]);
    const december = month(A, '2026-12-01', '2026-12-20', 1200, [{ date: '2026-12-15', amountCents: 10, name: 'Cloudhost Noord' }]);
    await importBankFile(T.ctx, { filename: 'okt.xml', bytes: october });
    await importBankFile(T.ctx, { filename: 'dec.xml', bytes: december });
    await createBookingRule(T.ctx, { name: 'Hosting', matchField: 'counterparty_name', matchValue: 'cloudhost', action: 'private' });
    const [a] = (await getBankRound(T.ctx)).items;
    expect(a).toMatchObject({
      iban: A,
      updatedThrough: '2026-12-20',
      fileThrough: '2026-12-20',
      missingDays: 8,
      reminder: 'monthly',
      due: null,
      balance: { status: 'mismatch', from: '2026-10-31', to: '2026-11-30', differenceCents: -300 },
      unprocessedCount: 2,
      proposalCount: 1,
      guide: { name: 'ABN AMRO' },
    });
    // Something is missing: the steps start there.
    expect(a!.guide.steps.join(' ')).toContain('vanaf 31 oktober 2026');

    await importBankFile(T.ctx, { filename: 'nov.xml', bytes: november });
    const [b] = (await getBankRound(T.ctx)).items;
    expect(b).toMatchObject({ balance: { status: 'ok', date: '2026-12-20', balanceCents: 1210 }, unprocessedCount: 3, proposalCount: 2 });
    expect(b!.guide.steps.join(' ')).toContain('vanaf 20 december 2026');
    const [t] = (await listBankTransactions(T.ctx, { status: 'unprocessed' })).items;
    await bookBankTransaction(T.ctx, { id: t!.id, booking: { type: 'private' } });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ unprocessedCount: 2, balance: { status: 'ok' } });
  });

  it('loose files in the wrong order give no lasting difference', async () => {
    const T = await createTenant('Rondje volgorde');
    for (const f of dailyFiles(A, 0, DAYS).reverse()) await importBankFile(T.ctx, { filename: f.name, bytes: f.data });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ balance: { status: 'ok', date: '2026-11-30', balanceCents: 10_599 } });
  });

  it('confirming that nothing happened moves the day, up to yesterday and never back', async () => {
    const T = await createTenant('Rondje bevestigen');
    const acc = await createBankAccount(T.ctx, { iban: B, name: 'Sparen' });
    const id = acc.id;
    await expect(confirmBankUpToDate(T.ctx, { bankAccountId: id })).rejects.toThrow(/Lees eerst een bankbestand/);
    await importBankFile(T.ctx, { filename: 'ing.csv', bytes: ingCsv(B, [{ date: '2026-11-20', amountCents: 100 }]) });
    expect((await dueBankAccounts(T.ctx)).map((d) => [d.id, d.updatedThrough, d.due])).toEqual([[id, '2026-11-20', { through: '2026-11-30', vatReturn: null }]]);
    await expect(confirmBankUpToDate(T.ctx, { bankAccountId: id, through: '2026-12-29' })).rejects.toThrow(/vandaag is nog niet voorbij/);
    await expect(confirmBankUpToDate(T.ctx, { bankAccountId: id, through: '2026-11-19' })).rejects.toThrow(/al bijgewerkt t\/m 20 november 2026/);
    expect(await confirmBankUpToDate(T.ctx, { bankAccountId: id })).toEqual({ bankAccountId: id, updatedThrough: '2026-12-28' });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ updatedThrough: '2026-12-28', fileThrough: '2026-11-20', missingDays: 0, due: null });
    expect(await dueBankAccounts(T.ctx)).toEqual([]);
    // The steps still start at the last file.
    expect((await getBankRound(T.ctx)).items[0]!.guide.steps.join(' ')).toContain('vanaf 20 november 2026');
  });

  it('reminds of the VAT return as long as the quarter is open, and not when the reminder is off', async () => {
    const T = await createTenant('Rondje btw');
    const r = await importBankFile(T.ctx, { filename: 'a.xml', bytes: month(A, '2026-07-01', '2026-09-15', 0, []) });
    const due = async () => (await getBankRound(T.ctx)).items[0]!.due;
    vi.setSystemTime(new Date('2026-10-02T10:00:00Z'));
    expect(await due()).toEqual({ through: '2026-09-30', vatReturn: { year: 2026, quarter: 3, dueDate: '2026-10-31' } });
    await updateBankAccount(T.ctx, { id: r.bankAccountId, updateReminder: 'off' });
    expect(await due()).toBeNull();
    await updateBankAccount(T.ctx, { id: r.bankAccountId, updateReminder: 'quarterly' });
    expect(await due()).toMatchObject({ through: '2026-09-30' });
    for (const quarter of [1, 2, 3]) await closeVatQuarter(T.ctx, { year: 2026, quarter }).catch(() => undefined);
    const closed = await asOwner(`select 1 from period_locks where administration_id = $1 and kind = 'vat' and end_date = '2026-09-30'`, [T.administrationId]);
    expect(closed.rowCount).toBe(1);
    expect(await due()).toEqual({ through: '2026-09-30', vatReturn: null });
  });

  it('several files of one day connect, and a file of today does not count today', async () => {
    const T = await createTenant('Rondje zelfde dag');
    const day = '2026-11-02';
    const part = (openingCents: number, amountCents: number, name: string) => month(A, day, day, openingCents, [{ date: day, amountCents, name }]);
    await importBankFile(T.ctx, { filename: 'b.xml', bytes: part(150, 20, 'Klant Beta') });
    await importBankFile(T.ctx, { filename: 'a.xml', bytes: part(100, 50, 'Klant Alfa') });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ balance: { status: 'ok', balanceCents: 170 }, updatedThrough: day });
    vi.useRealTimers();
    const now = today();
    await importBankFile(T.ctx, { filename: 'c.xml', bytes: month(A, '2026-11-03', now, 170, []) });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ updatedThrough: addDays(now, -1), missingDays: 0 });
  });

  describe('two files with a part of the same day (B246)', () => {
    const day = '2026-11-02';
    const part = (openingCents: number, ...amounts: number[]) => month(A, day, day, openingCents, amounts.map((amountCents) => ({ date: day, amountCents, name: 'Cloudhost Noord' })));
    const read = (ctx: Ctx, bytes: Uint8Array, filename = 'deel.xml') => importBankFile(ctx, { filename, bytes });
    const balance = async (ctx: Ctx) => (await getBankRound(ctx)).items[0]!.balance;
    const later = month(A, '2026-11-03', '2026-11-20', 900, []);
    const maybe = expect.stringMatching(/deel van 02-11-2026.*1 transactie van EUR -0,50 overgeslagen.*kan ook een andere betaling zijn.*saldo van die dag.*die hele dag/);

    it.each([['in order', 0], ['the later one first', 1]])('an equal payment in both, %s: the import warns at once, the round with a later file, and the whole day adds it', async (name, first) => {
      const T = await createTenant(`Rondje dagdeel ${name}`);
      const files = [part(1000, -50), part(950, -50)];
      expect(await read(T.ctx, files[first]!)).toMatchObject({ insertedCount: 1, warnings: [] });
      const second = await read(T.ctx, files[1 - first]!);
      expect(second).toMatchObject({ insertedCount: 0, duplicateCount: 1, warnings: [{ code: 'part_day_duplicate', message: maybe }] });
      // The warning stays with the import.
      const { rows } = await asOwner<{ warnings: unknown }>('select warnings from bank_imports where id = $1', [second.importId]);
      expect(rows[0]!.warnings).toEqual(second.warnings);
      expect(await balance(T.ctx)).toEqual({ status: 'ok', date: day, balanceCents: 950 });
      await read(T.ctx, later);
      expect(await balance(T.ctx)).toEqual({ status: 'mismatch', from: day, to: day, differenceCents: -50 });
      // The same files again repair nothing, a file of the whole day does.
      await read(T.ctx, files[0]!);
      expect(await balance(T.ctx)).toMatchObject({ status: 'mismatch', differenceCents: -50 });
      expect(await read(T.ctx, part(1000, -50, -50))).toMatchObject({ insertedCount: 1, duplicateCount: 1, warnings: [] });
      expect(await balance(T.ctx)).toEqual({ status: 'ok', date: '2026-11-20', balanceCents: 900 });
    });

    it('the zip with both parts adds it too', async () => {
      const T = await createTenant('Rondje dagdeel zip');
      const files = [part(1000, -50), part(950, -50)];
      for (const f of files) await read(T.ctx, f);
      const zip = createZip(files.map((data, i) => ({ name: `deel-${i}.xml`, data })));
      expect(await importBankFile(T.ctx, { filename: 'dag.zip', bytes: zip })).toMatchObject({ insertedCount: 1, duplicateCount: 1, warnings: [] });
      expect(await balance(T.ctx)).toMatchObject({ status: 'ok', balanceCents: 900 });
    });

    it('two different payments give no warning, whatever the order', async () => {
      for (const order of [[0, 1], [1, 0]]) {
        const T = await createTenant(`Rondje dagdeel anders ${order.join('')}`);
        const files = [part(1000, -50), part(950, -70)];
        for (const i of order) expect(await read(T.ctx, files[i]!)).toMatchObject({ insertedCount: 1, warnings: [] });
        expect(await balance(T.ctx)).toMatchObject({ status: 'ok', balanceCents: 880 });
      }
    });

    it('a balance that comes back to an earlier value: the round is right about complete files, the import says it may be a duplicate', async () => {
      const T = await createTenant('Rondje dagdeel terug');
      expect((await read(T.ctx, part(100_000, 3000, -5000, 5000))).warnings).toEqual([]);
      expect(await read(T.ctx, part(103_000, -5000))).toMatchObject({ insertedCount: 0, duplicateCount: 1, warnings: [{ code: 'part_day_duplicate' }] });
      expect(await balance(T.ctx)).toEqual({ status: 'ok', date: day, balanceCents: 103_000 });
    });

    it('the same file again gives no warning', async () => {
      const T = await createTenant('Rondje dagdeel zelfde');
      for (const n of [1, 0]) expect(await read(T.ctx, part(1000, -50))).toMatchObject({ insertedCount: n, warnings: [] });
    });

    it('a part read a second time is not held for another payment', async () => {
      const T = await createTenant('Rondje dagdeel opnieuw');
      const files = [part(1000, -50), part(950, -70)];
      for (const f of files) expect(await read(T.ctx, f)).toMatchObject({ insertedCount: 1, warnings: [] });
      expect(await read(T.ctx, files[1]!)).toMatchObject({ insertedCount: 0, duplicateCount: 1, warnings: [] });
    });

    it('a file from before the start date shares no day with the files after it', async () => {
      const T = await createTenant('Rondje dagdeel start');
      const acc = await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
      await updateBankAccount(T.ctx, { id: acc.id, importStartDate: day });
      // Only the closing balance of October is kept, on the first day.
      await read(T.ctx, month(A, '2026-10-01', '2026-11-01', 1100, [{ date: '2026-10-05', amountCents: -100, name: 'Huur' }]));
      const first = { date: day, amountCents: -50, name: 'Cloudhost Noord' };
      expect(await read(T.ctx, month(A, day, '2026-11-10', 1000, [first]))).toMatchObject({ insertedCount: 1, warnings: [] });
      // A longer file from the same day on has the payment of the first day too.
      expect(await read(T.ctx, month(A, day, '2026-11-20', 1000, [first, { date: '2026-11-15', amountCents: -80, name: 'Klant Beta' }]))).toMatchObject({ insertedCount: 1, duplicateCount: 1, warnings: [] });
    });

    it('a file that ends on a day without a transaction of that day leaves the check of that day on', async () => {
      const T = await createTenant('Rondje dagdeel ochtend');
      // Downloaded on the morning of the second day.
      expect((await read(T.ctx, month(A, '2026-11-01', day, 1000, [{ date: '2026-11-01', amountCents: -50, name: 'Huur' }]))).warnings).toEqual([]);
      // A transaction of that day that came from elsewhere.
      await read(T.ctx, part(5000, -30));
      expect((await read(T.ctx, part(950, -70))).warnings.map((w) => w.code)).toEqual(['stored_balance_mismatch']);
    });

    it('a file of more days that shares a day is checked on its other days (B277)', async () => {
      const long = month(A, day, '2026-11-20', 950, [{ date: day, amountCents: -70, name: 'Klant Alfa' }, { date: '2026-11-15', amountCents: -80, name: 'Klant Beta' }]);
      for (const order of [[part(1000, -50), long], [long, part(1000, -50)]]) {
        const T = await createTenant('Rondje dagdeel lang');
        for (const f of order) expect((await read(T.ctx, f)).warnings).toEqual([]);
        expect(await balance(T.ctx)).toMatchObject({ status: 'ok', balanceCents: 800 });
      }
      // Something on another day that the file does not have.
      const T = await createTenant('Rondje dagdeel lang extra');
      await read(T.ctx, part(1000, -50));
      await read(T.ctx, month(A, '2026-11-10', '2026-11-10', 950, [{ date: '2026-11-10', amountCents: -5, name: 'Huur' }]));
      expect((await read(T.ctx, long)).warnings.map((w) => w.code)).toEqual(['stored_balance_mismatch']);
    });

    it('a month that goes on where the month before stopped, in the middle of a day, gives no warning in either order (B277)', async () => {
      const october = month(A, '2026-10-01', '2026-10-31', 1000, [{ date: '2026-10-05', amountCents: -100, name: 'Huur' }, { date: '2026-10-31', amountCents: -50, name: 'Klant Alfa' }]);
      const november = month(A, '2026-10-31', '2026-11-30', 850, [{ date: '2026-10-31', amountCents: -20, name: 'Klant Beta' }, { date: '2026-11-10', amountCents: -30, name: 'Huur' }]);
      for (const order of [[october, november], [november, october]]) {
        const T = await createTenant('Rondje maandgrens');
        for (const f of order) expect(await read(T.ctx, f)).toMatchObject({ insertedCount: 2, warnings: [] });
        expect(await balance(T.ctx)).toEqual({ status: 'ok', date: '2026-11-30', balanceCents: 800 });
      }
    });

    it('an opening balance with the date of the previous closing balance connects (B277)', async () => {
      const october = month(A, '2026-10-01', '2026-10-31', 1000, [{ date: '2026-10-31', amountCents: -50, name: 'Klant Alfa' }]);
      const next = (openingCents: number) => camtBytes({ account: A, from: '2026-10-31', to: '2026-11-30', openingCents, period: null, txs: [{ date: '2026-11-10', amountCents: -30, name: 'Huur' }] });
      for (const order of [[october, next(950)], [next(950), october]]) {
        const T = await createTenant('Rondje vorige slotdatum');
        for (const f of order) expect(await read(T.ctx, f)).toMatchObject({ insertedCount: 1, warnings: [] });
      }
      const T = await createTenant('Rondje vorige slotdatum gat');
      await read(T.ctx, october);
      expect((await read(T.ctx, next(940))).warnings.map((w) => w.code)).toEqual(['continuity_mismatch']);
    });

    it('two parts of a day as csv: an equal payment in both is skipped, and the import says so (B246)', async () => {
      const T = await createTenant('Rondje dagdeel csv');
      const tx = { date: day, amountCents: -50, name: 'Cloudhost Noord', description: 'Abonnement' };
      expect(await read(T.ctx, ingCsv(A, [tx], 1000), 'ochtend.csv')).toMatchObject({ insertedCount: 1, warnings: [] });
      expect(await read(T.ctx, ingCsv(A, [tx], 950), 'middag.csv')).toMatchObject({ format: 'ing_csv', insertedCount: 0, duplicateCount: 1, warnings: [{ code: 'part_day_duplicate', message: maybe }] });
    });

    it('files of the first day that all go on from each other: the import and the round say in any order that it cannot be read (B281)', async () => {
      const files = [part(1000, 50), part(1050, -50)];
      const next = month(A, '2026-11-03', '2026-11-20', 1000, []);
      for (const order of [files, [...files].reverse()]) {
        const T = await createTenant('Rondje kring');
        for (const f of order) expect(await read(T.ctx, f)).toMatchObject({ insertedCount: 1, warnings: [] });
        // Every start connects, and the balance itself is not known.
        expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ balance: { status: 'ok', date: day, balanceCents: null }, ledger: { status: 'unknown' } });
        const imported = await read(T.ctx, next);
        expect(imported.warnings).toEqual([{ code: 'day_start_unclear', message: expect.stringContaining('2 november 2026') }]);
        expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ balance: { status: 'unclear', date: day }, ledger: { status: 'unknown' } });
        // A file that begins earlier shows the start.
        expect((await read(T.ctx, month(A, '2026-10-30', '2026-11-01', 1000, []))).warnings).toEqual([]);
        expect(await balance(T.ctx)).toEqual({ status: 'ok', date: '2026-11-20', balanceCents: 1000 });
      }
    });

    it('a file that does not connect with what is stored on its own days says so next to an unclear first day (B281)', async () => {
      const T = await createTenant('Rondje kring en dubbel');
      await read(T.ctx, part(1000, 50));
      await read(T.ctx, part(1050, -50));
      await read(T.ctx, month(A, '2026-11-10', '2026-11-10', 1000, [{ date: '2026-11-10', amountCents: -5, name: 'Huur' }]));
      expect((await read(T.ctx, month(A, '2026-11-03', '2026-11-20', 1000, [{ date: '2026-11-10', amountCents: -7, name: 'Huur' }]))).warnings.map((w) => w.code)).toEqual(['day_start_unclear', 'stored_balance_mismatch']);
    });

    it('an import keeps what its file held per day, stored or already known (B282)', async () => {
      const T = await createTenant('Rondje dagen bewaard');
      const days = async (importId: string) => (await asOwner<{ days: unknown }>('select days from bank_imports where id = $1', [importId])).rows[0]!.days;
      const first = await read(T.ctx, part(1000, -50, 20));
      expect(await days(first.importId)).toEqual([{ date: day, count: 2, cents: -30 }]);
      const again = await read(T.ctx, part(1000, -50, 20));
      expect(again).toMatchObject({ insertedCount: 0 });
      expect(await days(again.importId)).toEqual([{ date: day, count: 2, cents: -30 }]);
      expect(await days((await read(T.ctx, month(A, '2026-11-03', '2026-11-20', 970, []))).importId)).toEqual([]);
    });

    it('a part of which everything was already stored still holds a part of the day (B282)', async () => {
      const long = month(A, day, '2026-11-20', 900, [{ date: day, amountCents: -70, name: 'Klant Alfa' }, { date: '2026-11-15', amountCents: -80, name: 'Klant Beta' }]);
      const T = await createTenant('Rondje dagdeel bekend');
      await read(T.ctx, month(A, '2026-10-20', day, 1100, [{ date: '2026-10-20', amountCents: -100, name: 'Huur' }, { date: day, amountCents: -50, name: 'Cloudhost Noord' }]));
      expect(await read(T.ctx, part(950, -50))).toMatchObject({ insertedCount: 0, warnings: [{ code: 'part_day_duplicate' }] });
      expect(await read(T.ctx, long)).toMatchObject({ insertedCount: 2, warnings: [] });
      // A third equal payment is named too, next to a part that stored nothing itself.
      const U = await createTenant('Rondje dagdeel drie');
      for (const [opening, codes] of [[1000, []], [950, ['part_day_duplicate']], [900, ['part_day_duplicate']]] as const) expect((await read(U.ctx, part(opening, -50))).warnings.map((w) => w.code)).toEqual(codes);
    });

    it('an import from before the days were kept counts with what it stored itself (B282)', async () => {
      const T = await createTenant('Rondje dagdeel eerder');
      const long = month(A, day, '2026-11-20', 900, [{ date: day, amountCents: -70, name: 'Klant Alfa' }, { date: '2026-11-15', amountCents: -80, name: 'Klant Beta' }]);
      await read(T.ctx, month(A, '2026-10-20', day, 1100, [{ date: '2026-10-20', amountCents: -100, name: 'Huur' }, { date: day, amountCents: -50, name: 'Cloudhost Noord' }]));
      await read(T.ctx, part(950, -50));
      await asOwner('update bank_imports set days = null where administration_id = $1', [T.administrationId]);
      expect((await read(T.ctx, long)).warnings.map((w) => w.code)).toEqual(['stored_balance_mismatch']);
    });

    it('a part that is read after the file of the whole day warns, although nothing is missing, whichever import stored it (B282)', async () => {
      const T = await createTenant('Rondje dagdeel na hele dag');
      expect(await read(T.ctx, part(1000, -50))).toMatchObject({ insertedCount: 1, warnings: [] });
      expect(await read(T.ctx, part(1000, -50, -50, -50))).toMatchObject({ insertedCount: 2, duplicateCount: 1, warnings: [] });
      // The last one is from after the file with the whole day, and is another payment.
      for (const opening of [950, 900, 850]) expect(await read(T.ctx, part(opening, -50))).toMatchObject({ insertedCount: 0, duplicateCount: 1, warnings: [{ code: 'part_day_duplicate' }] });
    });

    it('the same period and balances with other transactions is not the same file again (B282)', async () => {
      const T = await createTenant('Rondje dagdeel lijkt zelfde');
      await read(T.ctx, part(1000, 50));
      await read(T.ctx, part(1050, -50));
      expect(await read(T.ctx, part(1000, 50))).toMatchObject({ insertedCount: 0, warnings: [] });
      expect(await read(T.ctx, part(1000, 50, 20, -20))).toMatchObject({ insertedCount: 2, warnings: [{ code: 'part_day_duplicate' }] });
    });

    it('a transaction that was read without the account in Othr is the same one when its file is read again (B282)', async () => {
      const T = await createTenant('Rondje andere rekening');
      const to = (acct: string) => `<NtryDtls><TxDtls><RltdPties><Cdtr><Nm>Spaarbank Zuid</Nm></Cdtr>${acct}</RltdPties></TxDtls></NtryDtls>`;
      const other = (id: string) => `<CdtrAcct><Id><Othr><Id>${id}</Id></Othr></Id></CdtrAcct>`;
      const bytes = (...accounts: string[]) => camtBytes({ account: A, from: day, openingCents: 1000, txs: accounts.map((acct, i) => ({ date: day, amountCents: -50 - i, rest: to(acct) })) });
      const [before, after] = [bytes('', ''), bytes(other('123456789'), other('NL02XBNK0000000001'))];
      // Without the element a transaction is what was stored before it was read: the same one without an account.
      const parsed = [before, after].map((b) => parseCamt053(new TextDecoder().decode(b)));
      expect(parsed[1]!.transactions.map((t) => [t.counterpartyIban, t.raw.counterAccount])).toEqual([['123456789', '123456789'], [null, 'NL02XBNK0000000001']]);
      expect({ ...parsed[1]!, transactions: parsed[1]!.transactions.map(({ raw: { counterAccount: _, ...raw }, ...t }) => ({ ...t, counterpartyIban: null, raw })) }).toEqual(parsed[0]);
      expect(await read(T.ctx, before)).toMatchObject({ insertedCount: 2, warnings: [] });
      expect(await read(T.ctx, after)).toMatchObject({ insertedCount: 0, duplicateCount: 2, warnings: [] });
    });

    it('each part that is read after the file of the whole day warns, although nothing is missing, and no part before it does (B282)', async () => {
      const whole = part(1000, -50, -60, -70);
      const [one, two, three] = [part(1000, -50), part(950, -60), part(890, -70)];
      const [mismatch, duplicate] = ['stored_balance_mismatch', 'part_day_duplicate'];
      for (const [order, expected] of [
        [[whole, one, two, three], [[], [mismatch], [duplicate], [duplicate]]],
        [[one, whole, two, three], [[], [], [duplicate], [duplicate]]],
        [[one, two, whole, three], [[], [], [], [duplicate]]],
        [[one, two, three, whole], [[], [], [], []]],
      ] as const) {
        const T = await createTenant('Rondje deel na hele dag');
        const codes: string[][] = [];
        for (const f of order) codes.push((await read(T.ctx, f)).warnings.map((w) => w.code));
        expect(codes).toEqual(expected);
        expect(await balance(T.ctx)).toEqual({ status: 'ok', date: day, balanceCents: 820 });
      }
    });

    describe('a part next to files that together look like the whole day (B246, B282)', () => {
      const [P, Q, R] = ['NL13TEST0123456789', 'NL02XBNK0000000001', 'NL02XBNK0000000002'];
      const paid = (openingCents: number, ...txs: [number, string][]) => camtBytes({ account: A, from: day, openingCents, txs: txs.map(([amountCents, iban]) => ({ date: day, amountCents, iban, name: 'Klant Alfa' })) });
      const inAnyOrder = <T,>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((x, i) => inAnyOrder([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
      const codesOf = async (files: readonly Uint8Array[]) => {
        const T = await createTenant('Rondje lijkt hele dag');
        const codes: string[][] = [];
        for (const f of files) codes.push((await read(T.ctx, f)).warnings.map((w) => w.code));
        return codes;
      };

      it('two parts with an equal payment after a part without a net amount: the second of the two warns in every order', async () => {
        const [loop, second, third] = [paid(1000, [80, Q], [-80, R]), paid(1000, [20, P]), paid(1020, [20, P])];
        for (const order of inAnyOrder([loop, second, third])) {
          const at = Math.max(order.indexOf(second), order.indexOf(third));
          expect((await codesOf(order))[at]).toEqual(['part_day_duplicate']);
        }
      });

      it('a part with the opening balance of a longer file, read after it: the balance warns; read before it, nothing shows that it is another payment', async () => {
        const [long, short] = [paid(1000, [50, P], [50, Q]), paid(1000, [50, Q])];
        expect(await codesOf([long, short])).toEqual([[], ['stored_balance_mismatch']]);
        expect(await codesOf([short, long])).toEqual([[], []]);
      });

      it('the part that is read last warns, whatever the order of the files before it and of a statement without transactions', async () => {
        for (const before of inAnyOrder([paid(1030, [-30, P], [50, Q]), paid(1000), paid(1000, [50, R], [-50, Q])])) expect((await codesOf([...before, paid(1030, [-30, P])])).at(-1)).toEqual(['part_day_duplicate']);
      });
    });

    describe('without balances, as the csv of bunq (B282)', () => {
      const pay = (amountCents: number, date = day) => ({ date, amountCents, name: 'Cloudhost Noord', description: 'Abonnement' });
      const csv = (...txs: ReturnType<typeof pay>[]) => bunqCsv(A, txs);
      const codes = async (ctx: Ctx, bytes: Uint8Array) => (await read(ctx, bytes, 'bunq.csv')).warnings.map((w) => w.code);

      it('a day of which an earlier import has more: what is skipped as a duplicate is named, without a balance in the text', async () => {
        const T = await createTenant('Rondje bunq deel');
        expect(await codes(T.ctx, csv(pay(-20, '2026-11-01'), pay(-50), pay(-10)))).toEqual([]);
        const second = await read(T.ctx, csv(pay(-50), pay(-70), pay(-90, '2026-11-05')), 'bunq.csv');
        expect(second).toMatchObject({ insertedCount: 2, duplicateCount: 1, warnings: [{ code: 'part_day_duplicate', message: expect.stringMatching(/deel van 02-11-2026.*1 transactie van EUR -0,50 overgeslagen.*Vergelijk de transacties van die dag/) }] });
        expect(second.warnings[0]!.message).not.toContain('saldo');
      });

      it('two parts of one day, and the same part again', async () => {
        const T = await createTenant('Rondje bunq dag');
        expect(await codes(T.ctx, csv(pay(-50), pay(-10)))).toEqual([]);
        expect(await codes(T.ctx, csv(pay(-50), pay(-20)))).toEqual(['part_day_duplicate']);
        expect(await codes(T.ctx, csv(pay(-50), pay(-10)))).toEqual([]);
      });

      it('a file with every stored transaction of the day overlaps, and says nothing', async () => {
        const T = await createTenant('Rondje bunq overlap');
        await codes(T.ctx, csv(pay(-20, '2026-11-01'), pay(-50), pay(-10)));
        expect(await codes(T.ctx, csv(pay(-50), pay(-10), pay(-50), pay(-90, '2026-11-05')))).toEqual([]);
        // The day in between is in the file as a whole, also when something else is stored on it.
        await codes(T.ctx, csv(pay(-33, '2026-11-03')));
        await codes(T.ctx, csv(pay(-44, '2026-11-03')));
        expect(await codes(T.ctx, csv(pay(-50), pay(-10), pay(-50), pay(-33, '2026-11-03'), pay(-90, '2026-11-05')))).toEqual([]);
      });

      it('an older export that overlaps, read after the newer one, says nothing; another part of its last day does', async () => {
        const T = await createTenant('Rondje bunq ouder');
        await codes(T.ctx, csv(pay(-20, '2026-11-01'), pay(-50), pay(-10), pay(-50)));
        expect(await codes(T.ctx, csv(pay(-20, '2026-11-01'), pay(-50), pay(-10)))).toEqual([]);
        expect(await codes(T.ctx, csv(pay(-20, '2026-11-01'), pay(-10)))).toEqual(['part_day_duplicate']);
      });

      it('a day without anything skipped gives no warning', async () => {
        const T = await createTenant('Rondje bunq anders');
        await codes(T.ctx, csv(pay(-50)));
        expect(await codes(T.ctx, csv(pay(-70)))).toEqual([]);
      });
    });

    it('a period that is missing before two files that share a day is still named', async () => {
      const T = await createTenant('Rondje dagdeel gat');
      await read(T.ctx, month(A, '2026-09-01', '2026-09-10', 2000, [{ date: '2026-09-05', amountCents: -100, name: 'Huur' }]));
      // 11 to 30 September is never read. Nothing happened on 31 October.
      expect((await read(T.ctx, month(A, '2026-10-01', '2026-10-31', 1000, [{ date: '2026-10-05', amountCents: -100, name: 'Huur' }]))).warnings.map((w) => w.code)).toEqual(['continuity_mismatch']);
      expect((await read(T.ctx, month(A, '2026-10-31', '2026-11-30', 900, [{ date: '2026-11-05', amountCents: -50, name: 'Huur' }]))).warnings.map((w) => w.code)).toEqual(['continuity_mismatch']);
    });
  });

  it('the warnings of an import can be read again later, with the last five files of the account', async () => {
    const T = await createTenant('Rondje laatste bestanden');
    const quiet = (day: string, openingCents = 100) => month(A, day, day, openingCents, []);
    for (const n of [1, 2, 3, 4]) await importBankFile(T.ctx, { filename: `dag-${n}.xml`, bytes: quiet(`2026-11-0${n}`) });
    const gap = await importBankFile(T.ctx, { filename: 'gat.xml', bytes: quiet('2026-11-09', 250) });
    expect(gap.warnings.map((w) => w.code)).toEqual(['continuity_mismatch']);
    const last = await importBankFile(T.ctx, { filename: 'b.xml', bytes: month(A, '2026-11-05', '2026-11-06', 100, [DAYS[1]!]) });
    await importBankFile(T.ctx, { filename: 'ander.xml', bytes: month(B, '2026-11-01', '2026-11-01', 0, []) });
    const { items } = await listBankAccounts(T.ctx);
    const imports = items.find((i) => i.iban === A)!.recentImports;
    expect(imports.map((i) => i.filename)).toEqual(['b.xml', 'gat.xml', 'dag-4.xml', 'dag-3.xml', 'dag-2.xml']);
    expect(imports[0]).toEqual({ id: last.importId, filename: 'b.xml', importedOn: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), periodStart: '2026-11-05', periodEnd: '2026-11-06', insertedCount: 1, duplicateCount: 0, skippedCount: 0, warnings: last.warnings });
    expect(imports[1]!.warnings).toEqual(gap.warnings);
    expect(items.find((i) => i.iban === B)!.recentImports.map((i) => i.filename)).toEqual(['ander.xml']);
  });

  it('a file from before the start does not make the start date up to date', async () => {
    const T = await createTenant('Rondje startdatum');
    const acc = await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
    await updateBankAccount(T.ctx, { id: acc.id, importStartDate: '2026-12-01' });
    await importBankFile(T.ctx, { filename: 'nov.xml', bytes: month(A, '2026-11-01', '2026-11-30', 0, [{ date: '2026-11-03', amountCents: 600, name: 'Klant' }]) });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ updatedThrough: '2026-11-30', missingDays: 28, unprocessedCount: 0, balance: { status: 'ok', balanceCents: 600 } });
  });

  it('A sees and changes nothing of B', async () => {
    const [T, Other] = [await createTenant('Rondje A'), await createTenant('Rondje B')];
    const r = await importBankFile(Other.ctx, { filename: 'b.xml', bytes: month(A, '2026-07-01', '2026-09-15', 0, [{ date: '2026-07-02', amountCents: 5, name: 'x' }]) });
    expect(await getBankRound(T.ctx)).toEqual({ items: [] });
    expect(await dueBankAccounts(T.ctx)).toEqual([]);
    await expect(confirmBankUpToDate(T.ctx, { bankAccountId: r.bankAccountId })).rejects.toMatchObject({ code: 'not_found' });
    expect((await getBankRound(Other.ctx)).items[0]).toMatchObject({ updatedThrough: '2026-09-15' });
  });
});

describe('the balance of the bank against the ledger (B230)', () => {
  const ledgerOf = async (ctx: Ctx) => (await getBankRound(ctx)).items[0]!.ledger;
  const bookAll = async (ctx: Ctx) => {
    for (const t of (await listBankTransactions(ctx, { status: 'unprocessed' })).items) await bookBankTransaction(ctx, { id: t.id, booking: { type: 'private' } });
  };
  const january = month(A, '2026-01-01', '2026-01-31', 1000, [{ date: '2026-01-05', amountCents: 500, name: 'Klant' }, { date: '2026-01-20', amountCents: -200, name: 'Cloudhost Noord' }]);

  it('without an opening balance the files connect and the ledger does not: it points at the start', async () => {
    const T = await createTenant('Saldo zonder begin');
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    const expected = { status: 'mismatch', date: '2026-01-31', bankCents: 1300, differenceCents: 1000, since: 'start', firstDay: '2026-01-01', advice: expect.stringContaining('Instellingen, Boekhouding importeren') };
    expect(await ledgerOf(T.ctx)).toEqual({ ...expected, ledgerCents: 0, unbookedCents: 300 });
    await bookAll(T.ctx);
    expect(await ledgerOf(T.ctx)).toEqual({ ...expected, ledgerCents: 300, unbookedCents: 0 });
    expect((await getBankRound(T.ctx)).items[0]!.balance).toEqual({ status: 'ok', date: '2026-01-31', balanceCents: 1300 });
  });

  it('with the right opening balance it agrees, also while transactions are not booked yet', async () => {
    const T = await createTenant('Saldo met begin');
    await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
    await startWith(T.ctx, 2026, { '1000': 1000, '0500': -1000 });
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'ok', date: '2026-01-31', ledgerCents: 1000, unbookedCents: 300 });
    await bookAll(T.ctx);
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'ok', date: '2026-01-31', ledgerCents: 1300, unbookedCents: 0 });
  });

  it('a wrong opening balance: says that it cannot be changed any more', async () => {
    const T = await createTenant('Saldo fout begin');
    await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
    await startWith(T.ctx, 2026, { '1000': 900, '0500': -900 });
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    expect(await ledgerOf(T.ctx)).toMatchObject({ status: 'mismatch', differenceCents: 100, since: 'start', firstDay: '2026-01-01', advice: expect.stringContaining('kan niet meer worden gewijzigd') });
  });

  it('after an auditfile the balance in it is compared with the first file of each account', async () => {
    const T = await createTenant('Saldo na auditfile');
    await importAuditfile(T.ctx);
    const start = new Map(
      (
        await asOwner<{ iban: string; cents: number }>(
          `select b.iban, sum(l.amount_cents)::int as cents from bank_accounts b join journal_lines l on l.administration_id = b.administration_id and l.ledger_account_id = b.ledger_account_id
            where b.administration_id = $1 group by b.iban`,
          [T.administrationId],
        )
      ).rows.map((r) => [r.iban, r.cents]),
    );
    const [right, wrong] = ['NL69TEST0000000001', 'NL42TEST0000000002'];
    expect(start.get(right)).not.toBe(0);
    const file = (iban: string, openingCents: number) => month(iban, '2026-01-01', '2026-01-31', openingCents, [{ date: '2026-01-05', amountCents: 500, name: 'Klant' }]);
    expect((await importBankFile(T.ctx, { filename: 'goed.xml', bytes: file(right, start.get(right)!) })).warnings).toEqual([]);
    await importBankFile(T.ctx, { filename: 'fout.xml', bytes: file(wrong, start.get(wrong)! + 700) });
    const ledgers = async () => new Map((await getBankRound(T.ctx)).items.map((i) => [i.iban, i.ledger]));
    expect((await ledgers()).get(right)).toEqual({ status: 'ok', date: '2026-01-31', ledgerCents: start.get(right), unbookedCents: 500 });
    expect((await ledgers()).get(wrong)).toMatchObject({ status: 'mismatch', differenceCents: 700, unbookedCents: 500, since: 'start', firstDay: '2026-01-01', advice: expect.stringContaining('kan niet meer worden gewijzigd') });
    await bookAll(T.ctx);
    expect((await ledgers()).get(right)).toEqual({ status: 'ok', date: '2026-01-31', ledgerCents: start.get(right)! + 500, unbookedCents: 0 });
    // Without a file of its own there is nothing to compare.
    expect((await ledgers()).get('NL15TEST0000000003')).toMatchObject({ status: 'unknown' });
  });

  it('a first month that is missing after the opening balance shows, and is gone once it is read', async () => {
    const T = await createTenant('Saldo eerste maand');
    await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
    await startWith(T.ctx, 2026, { '1000': 1000, '0500': -1000 });
    await importBankFile(T.ctx, { filename: 'feb.xml', bytes: month(A, '2026-02-01', '2026-02-28', 1300, []) });
    expect(await ledgerOf(T.ctx)).toMatchObject({ status: 'mismatch', differenceCents: 300, since: 'start', firstDay: '2026-02-01', advice: expect.stringContaining('Lees eerst de eerdere bankbestanden in') });
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    expect(await ledgerOf(T.ctx)).toMatchObject({ status: 'ok', date: '2026-02-28' });
  });

  it('transactions from before an opening balance that came later are in that balance', async () => {
    const T = await createTenant('Saldo begin later');
    await importBankFile(T.ctx, { filename: 'dec.xml', bytes: month(A, '2025-12-01', '2025-12-31', 600, [{ date: '2025-12-10', amountCents: 400, name: 'Klant' }]) });
    await startWith(T.ctx, 2026, { '1000': 1000, '0500': -1000 });
    // The files end before the bookkeeping starts: nothing to compare yet.
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'unknown' });
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'ok', date: '2026-01-31', ledgerCents: 1000, unbookedCents: 300 });
  });

  it('is unknown as long as the files do not connect, or have no balance', async () => {
    const T = await createTenant('Saldo onbekend');
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    await importBankFile(T.ctx, { filename: 'mrt.xml', bytes: month(A, '2026-03-01', '2026-03-31', 5000, []) });
    expect((await getBankRound(T.ctx)).items[0]).toMatchObject({ balance: { status: 'mismatch' }, ledger: { status: 'unknown' } });
  });

  it('closing a quarter and a year shows the difference and is still allowed', async () => {
    const T = await createTenant('Saldo afsluiten');
    await importBankFile(T.ctx, { filename: 'q1.xml', bytes: month(A, '2025-01-01', '2025-06-10', 1000, [{ date: '2025-02-03', amountCents: 500, name: 'Klant' }]) });
    const [account] = (await listBankAccounts(T.ctx)).items;
    await bookAll(T.ctx);
    // Also when the account is archived.
    await updateBankAccount(T.ctx, { id: account!.id, archived: true });
    const status = await getPeriodStatus(T.ctx, { year: 2025 });
    const known = { bankAccountId: account!.id, iban: A, archived: true, ledgerCents: 500, unbookedCents: 0 };
    expect(status.quarters[0]!.bankBalances).toEqual([
      { ...known, name: account!.name, date: '2025-03-31', bankCents: 1500, differenceCents: 1000, cause: { since: 'start', firstDay: '2025-01-01', advice: expect.stringContaining('beginbalans') } },
    ]);
    // The files end on 10 June: the user compares with the statement.
    expect(status.quarters[1]!.bankBalances).toMatchObject([{ ...known, date: '2025-06-30', bankCents: null, differenceCents: null, cause: null }]);
    expect(status.bankBalances).toMatchObject([{ ...known, date: '2025-12-31', bankCents: null, differenceCents: null, cause: null }]);

    for (const quarter of [1, 2, 3, 4]) expect((await closeVatQuarter(T.ctx, { year: 2025, quarter })).closed).toBe(true);
    await closeFiscalYear(T.ctx, { year: 2025 });
    expect(await getPeriodStatus(T.ctx, { year: 2025 })).toMatchObject({ yearClosed: { closedAt: expect.any(String) }, bankBalances: [known] });
  });

  it('after the last file the balance counts up to the day that the user confirmed, and says so (B219)', async () => {
    const T = await createTenant('Saldo bevestigd');
    const account = await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
    await startWith(T.ctx, 2026, { '1000': 1000, '0500': -1000 });
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    const quarters = async () => (await getPeriodStatus(T.ctx, { year: 2026 })).quarters.flatMap((q) => q.bankBalances.map((b) => [b.date, b.bankCents, b.differenceCents, b.confirmedAfter]));
    expect(await quarters()).toEqual([['2026-03-31', null, null, undefined], ['2026-06-30', null, null, undefined], ['2026-09-30', null, null, undefined]]);

    await confirmBankUpToDate(T.ctx, { bankAccountId: account.id });
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'ok', date: '2026-12-28', ledgerCents: 1000, unbookedCents: 300, confirmedAfter: '2026-01-31' });
    const confirmed = [1300, 0, '2026-01-31'];
    expect(await quarters()).toEqual([['2026-03-31', ...confirmed], ['2026-06-30', ...confirmed], ['2026-09-30', ...confirmed]]);

    await bookAll(T.ctx);
    expect(await ledgerOf(T.ctx)).toMatchObject({ status: 'ok', ledgerCents: 1300 });
    // A next file: now its balance counts. Its payment is on a confirmed day, so the user confirms again.
    await importBankFile(T.ctx, { filename: 'feb.xml', bytes: month(A, '2026-02-01', '2026-02-28', 1300, [{ date: '2026-02-10', amountCents: 700, name: 'Klant' }]) });
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'ok', date: '2026-02-28', ledgerCents: 1300, unbookedCents: 700 });
    await confirmBankUpToDate(T.ctx, { bankAccountId: account.id });
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'ok', date: '2026-12-28', ledgerCents: 1300, unbookedCents: 700, confirmedAfter: '2026-02-28' });
    // Files that do not connect say nothing about the days after them.
    await importBankFile(T.ctx, { filename: 'apr.xml', bytes: month(A, '2026-04-01', '2026-04-30', 9000, []) });
    expect(await ledgerOf(T.ctx)).toEqual({ status: 'unknown' });
    expect((await quarters()).map((q) => q[1])).toEqual([null, null, null]);
  });

  describe('a file that is read after the confirmation (B219)', () => {
    const ENDED = { code: 'confirmation_ended', message: 'Je bevestigde eerder dat er na 31 januari 2026 geen transacties meer waren. Dit bestand heeft er wel, dus die bevestiging is vervallen.' };
    const february = (to: string, txs: typeof DAYS) => month(A, '2026-02-01', to, 1300, txs);
    async function confirmed(name: string) {
      const T = await createTenant(name);
      const { bankAccountId } = await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
      await confirmBankUpToDate(T.ctx, { bankAccountId, through: '2026-02-28' });
      const updatedThrough = async () => (await getBankRound(T.ctx)).items.find((i) => i.id === bankAccountId)!.updatedThrough;
      expect(await updatedThrough()).toBe('2026-02-28');
      return { T, bankAccountId, updatedThrough };
    }

    it('ends it with a transaction on a confirmed day, and says so', async () => {
      const { T, bankAccountId, updatedThrough } = await confirmed('Bevestiging vervalt');
      const r = await importBankFile(T.ctx, { filename: 'feb.xml', bytes: february('2026-02-20', [{ date: '2026-02-10', amountCents: 700, name: 'Klant' }]) });
      expect(r.warnings).toEqual([ENDED]);
      expect(await updatedThrough()).toBe('2026-02-20');
      const { bankBalances } = (await getPeriodStatus(T.ctx, { year: 2026 })).quarters[0]!;
      expect(bankBalances).toMatchObject([{ bankCents: null }]);
      expect(bankBalances[0]!.confirmedAfter).toBeUndefined();
      const audit = await asOwner<{ summary: Record<string, unknown> }>("select summary from audit_log where administration_id = $1 and action = 'bank_file.import' order by occurred_at desc limit 1", [T.administrationId]);
      expect(audit.rows).toMatchObject([{ summary: { confirmationEnded: '2026-02-28' } }]);
      // Once: after that there is nothing to end, and the user can confirm again.
      expect((await importBankFile(T.ctx, { filename: 'feb-2.xml', bytes: february('2026-02-20', [{ date: '2026-02-10', amountCents: 700, name: 'Klant' }]) })).warnings).toEqual([]);
      await confirmBankUpToDate(T.ctx, { bankAccountId, through: '2026-02-28' });
      expect(await updatedThrough()).toBe('2026-02-28');
    });

    it('also in a file with more accounts, for the account it is about', async () => {
      const { T, updatedThrough } = await confirmed('Bevestiging meer rekeningen');
      const bytes = camtBytes({ account: A, from: '2026-02-01', to: '2026-02-20', openingCents: 1300, txs: [{ date: '2026-02-10', amountCents: 700 }] }, { account: B, from: '2026-02-01', to: '2026-02-20', openingCents: 0, txs: [{ date: '2026-02-10', amountCents: 5 }] });
      const results = await importBankAccounts(T.ctx, { filename: 'feb.xml', bytes });
      expect(results.map((r) => r.result?.warnings)).toEqual([[ENDED], []]);
      expect(await updatedThrough()).toBe('2026-02-20');
    });

    it('stays for a file after the confirmed day, and for one without a transaction on a confirmed day', async () => {
      const { T, updatedThrough } = await confirmed('Bevestiging blijft');
      expect((await importBankFile(T.ctx, { filename: 'feb.xml', bytes: february('2026-02-20', []) })).warnings).toEqual([]);
      expect(await updatedThrough()).toBe('2026-02-28');
      // The same file as before the confirmation: nothing in it is after the last day that the files had.
      await importBankFile(T.ctx, { filename: 'jan-2.xml', bytes: january });
      expect(await updatedThrough()).toBe('2026-02-28');
      const r = await importBankFile(T.ctx, { filename: 'mrt.xml', bytes: month(A, '2026-03-01', '2026-03-20', 1300, [{ date: '2026-03-01', amountCents: 700, name: 'Klant' }]) });
      expect(r.warnings.map((w) => w.code)).not.toContain('confirmation_ended');
      const rows = await asOwner<{ d: string }>('select confirmed_through::text as d from bank_accounts where administration_id = $1', [T.administrationId]);
      expect(rows.rows).toEqual([{ d: '2026-02-28' }]);
    });
  });

  it('two files that share the last day, with an equal payment in each: after that day the balance stays unknown (B219, B246)', async () => {
    const T = await createTenant('Saldo dagdeel bevestigd');
    const day = '2026-11-02';
    const part = (openingCents: number) => month(A, day, day, openingCents, [{ date: day, amountCents: -50, name: 'Cloudhost Noord' }]);
    const { bankAccountId } = await importBankFile(T.ctx, { filename: 'ochtend.xml', bytes: part(1000) });
    expect(await importBankFile(T.ctx, { filename: 'avond.xml', bytes: part(950) })).toMatchObject({ insertedCount: 0 });
    await confirmBankUpToDate(T.ctx, { bankAccountId });
    expect((await getBankRound(T.ctx)).items[0]!.ledger).toMatchObject({ date: day });
    expect((await getBankRound(T.ctx)).items[0]!.ledger).not.toHaveProperty('confirmedAfter');
    // Both payments are stored: the confirmation counts.
    await importBankFile(T.ctx, { filename: 'dag.xml', bytes: month(A, day, day, 1000, [1, 2].map(() => ({ date: day, amountCents: -50, name: 'Cloudhost Noord' }))) });
    expect((await getBankRound(T.ctx)).items[0]!.ledger).toMatchObject({ date: '2026-12-28', confirmedAfter: day });
  });

  it('a difference stays a difference on the confirmed day (B219)', async () => {
    const T = await createTenant('Saldo bevestigd verschil');
    await importBankFile(T.ctx, { filename: 'jan.xml', bytes: january });
    await confirmBankUpToDate(T.ctx, { bankAccountId: (await listBankAccounts(T.ctx)).items[0]!.id });
    expect(await ledgerOf(T.ctx)).toMatchObject({ status: 'mismatch', date: '2026-12-28', bankCents: 1300, differenceCents: 1000, since: 'start', confirmedAfter: '2026-01-31' });
  });

  it('the last day of a quarter is not known once a later file shows that something of that day is missing (B246)', async () => {
    const T = await createTenant('Saldo dagdeel');
    const day = '2026-03-31';
    const part = (openingCents: number) => month(A, day, day, openingCents, [{ date: day, amountCents: -50, name: 'Cloudhost Noord' }]);
    await importBankFile(T.ctx, { filename: 'ochtend.xml', bytes: part(1000) });
    // The equal payment of the evening is held for the one of the morning.
    expect(await importBankFile(T.ctx, { filename: 'avond.xml', bytes: part(950) })).toMatchObject({ insertedCount: 0 });
    const bankCents = async () => (await getPeriodStatus(T.ctx, { year: 2026 })).quarters[0]!.bankBalances.map((b) => b.bankCents);
    await importBankFile(T.ctx, { filename: 'april.xml', bytes: month(A, '2026-04-01', '2026-04-30', 900, []) });
    expect((await getBankRound(T.ctx)).items[0]!.balance).toMatchObject({ status: 'mismatch', from: day, to: day });
    expect(await bankCents()).toEqual([null]);
    await importBankFile(T.ctx, { filename: 'dag.xml', bytes: month(A, day, day, 1000, [1, 2].map(() => ({ date: day, amountCents: -50, name: 'Cloudhost Noord' }))) });
    expect(await bankCents()).toEqual([900]);
  });

  it('the year has the balance too, and a period that is not over or before the start has none', async () => {
    const T = await createTenant('Saldo jaar');
    await createBankAccount(T.ctx, { iban: A, name: 'Zakelijk' });
    await startWith(T.ctx, 2025, { '1000': 900, '0500': -900 });
    await importBankFile(T.ctx, { filename: 'jaar.xml', bytes: month(A, '2025-01-01', '2026-01-15', 1000, []) });
    expect((await getPeriodStatus(T.ctx, { year: 2025 })).bankBalances).toMatchObject([{ date: '2025-12-31', ledgerCents: 900, bankCents: 1000, differenceCents: 100, cause: { since: 'start' } }]);
    const empty = async (year: number) => {
      const s = await getPeriodStatus(T.ctx, { year });
      return [...s.quarters, s].map((p) => p.bankBalances.length);
    };
    expect(await empty(2024)).toEqual([0, 0, 0, 0, 0]);
    expect(await empty(2026)).toEqual([1, 1, 1, 0, 0]);
  });

  it('an account with a file and no transactions is not left out when the balance is unknown', async () => {
    const T = await createTenant('Saldo stil');
    await importBankFile(T.ctx, { filename: 'q1.xml', bytes: month(A, '2025-01-01', '2025-04-10', 1000, []) });
    const status = await getPeriodStatus(T.ctx, { year: 2025 });
    expect(status.quarters.map((q) => q.bankBalances.map((b) => [b.ledgerCents, b.bankCents]))).toEqual([[[0, 1000]], [[0, null]], [[0, null]], [[0, null]]]);
    // Only the day before its first file is known: that is the balance it opens with.
    expect((await getPeriodStatus(T.ctx, { year: 2024 })).quarters.map((q) => q.bankBalances.length)).toEqual([0, 0, 0, 1]);
  });

  it('A sees nothing of the balances of B', async () => {
    const [T, Other] = [await createTenant('Saldo A'), await createTenant('Saldo B')];
    await importBankFile(Other.ctx, { filename: 'jan.xml', bytes: january });
    expect((await getPeriodStatus(T.ctx, { year: 2026 })).quarters.flatMap((q) => q.bankBalances)).toEqual([]);
    expect((await getPeriodStatus(Other.ctx, { year: 2026 })).quarters[0]!.bankBalances).toHaveLength(1);
  });
});
