import '../helpers/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { type PriorRubrics } from '../../src/core/prior-figures';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { reverseJournalEntry } from '../../src/services/journal';
import { asOwner, createTenant, inAppTransaction } from '../helpers/db';
import { type EarlyEntry, insertEarly, insertEntry } from '../helpers/early-entry';
import { importAuditfile } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';
import { closeSplitQuarter, priorFigures, storeReturn } from '../helpers/prior-figures';
import { type RawLine } from '../helpers/vat-corrections';

// Migration 0047: what the database itself refuses before the first day of an imported auditfile, and what it lets
// through for an administration that has an entry there from before that rule. And migration 0051: the figures of the
// previous package in a return.

type Tenant = Awaited<ReturnType<typeof createTenant>>;

async function withImport(name: string): Promise<Tenant> {
  const T = await createTenant(name);
  await importAuditfile(T.ctx, miniXaf({ startDate: '2025-02-15', endDate: '2025-11-30', opening: [['1300', 50000], ['0500', -50000]], txs: [] }), 'a.xaf');
  return T;
}

describe('before the first day of an imported auditfile', () => {
  let T: Tenant;
  beforeAll(async () => {
    T = await withImport('Database voor de import');
  });
  const attempt = (e: EarlyEntry) => inAppTransaction({ userId: T.userId, administrationId: T.administrationId }, async (c) => void (await insertEntry(c, T, e)));

  it.each<[string, EarlyEntry, RegExp]>([
    ['the day before', { date: '2025-02-14' }, /Date 2025-02-14 lies before the imported ledger history/],
    ['a year before', { date: '2024-02-14' }, /Date 2024-02-14 lies before the imported ledger history/],
    ['only the VAT date', { date: '2025-12-01', vatDate: '2025-02-14' }, /VAT date 2025-02-14 lies before the imported ledger history/],
    ['the first day of the import', { date: '2025-02-15' }, /holds imported ledger history/],
  ])('refuses an entry: %s', async (_, entry, message) => expect((await attempt(entry))?.message).toMatch(message));

  it('takes an entry on the day after the import', async () => expect(await attempt({ date: '2025-12-01' })).toBeUndefined());

  it('refuses the reversal there of an entry that is not there itself', async () => {
    const r = await asOwner<{ id: string }>(`select id from journal_entries where administration_id = $1 and date = '2025-12-01'`, [T.administrationId]);
    expect((await attempt({ date: '2025-02-14', reverses: r.rows[0]!.id, lines: [['4900', -100], ['0520', 100]] }))?.message).toMatch(/Date 2025-02-14 lies before the imported ledger history/);
  });
});

describe('with an entry there from before the rule', () => {
  it('takes the reversal of that entry, on its own date', async () => {
    const T = await withImport('Tegenboeken voor de import');
    const id = await insertEarly(T, { date: '2024-12-31' });
    expect(await reverseJournalEntry(T.ctx, { entryId: id, date: '2024-12-31' })).toMatchObject({ entryNo: expect.any(Number) });
  });

  it('takes the closing of its VAT quarter and of its year, and the imported year closes after it', async () => {
    const T = await withImport('Afsluiten voor de import');
    await insertEarly(T, { date: '2024-12-31', lines: [['1100', 12100], ['8000', -10000, 'base'], ['1500', -2100, 'vat']] });
    expect(await closeVatQuarter(T.ctx, { year: 2024, quarter: 4 })).toMatchObject({ payableCents: 2100, journalEntryId: expect.any(String) });
    expect(await closeFiscalYear(T.ctx, { year: 2024 })).toMatchObject({ resultCents: 10000, journalEntryId: expect.any(String) });
    await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });
});

describe('the figures of the previous package in a return (B268, migration 0051)', () => {
  let T: Tenant;
  let rubrics: PriorRubrics;
  beforeAll(async () => {
    T = await createTenant('Cijfers van het vorige pakket');
    const txs: Parameters<typeof miniXaf>[0]['txs'] = [{ date: '2025-10-10', lines: [['1300', 12100, 'A'], ['8000', -10000, undefined, 'BTW1'], ['1500', -2100]] }];
    await importAuditfile(T.ctx, miniXaf({ endDate: '2025-11-30', opening: [['1300', 50000], ['0500', -50000]], vat: true, txs }), 'a.xaf');
    rubrics = await priorFigures(T.ctx, { year: 2025, quarter: 4 }, { '5b': { baseCents: 0, vatCents: 500 } });
  });
  const LINES: RawLine[] = [['1500', 2100], ['1400', -500], ['1550', -1600]];
  const prior = (o: object = {}) => ({ through: '2025-11-30', source: 'entered', rubrics, ...o });
  const attempt = async (p: unknown, lines: RawLine[] = LINES, q = { year: 2025, quarter: 4 }) => {
    const payableCents = -(lines.find(([account]) => account === '1550')?.[1] ?? 0);
    const e = await inAppTransaction(T, async (c) => {
      await storeReturn(c, T, { ...q, rubrics: p === undefined ? {} : { parts: { prior: p } }, payableCents, lines });
      await c.query('set constraints all immediate');
      throw new Error('accepted');
    });
    return e?.message;
  };

  it('takes them with a closing entry that moves exactly their VAT, and a return without them as before', async () => {
    expect(await attempt(prior())).toBe('accepted');
    expect(await attempt(undefined, [])).toBe('accepted');
  });

  it.each<[string, RawLine[]]>([
    ['no closing entry', []],
    ['another amount on Te betalen btw', [['1500', 2000], ['1400', -500], ['1550', -1500]]],
    ['nothing on Te vorderen btw', [['1500', 2100], ['1550', -2100]]],
    ['the net amount on one account', [['1500', 1600], ['1550', -1600]]],
  ])('refuses a closing entry that does not clear them: %s', async (_, lines) => expect(await attempt(prior(), lines)).toMatch(/do not hold the VAT of the previous package/));

  it('refuses a closing entry for the imported VAT when the return does not have the figures', async () => expect(await attempt(undefined, LINES)).toMatch(/the VAT accounts are not 0/));

  it.each([['an earlier day', '2025-11-29'], ['the last day of the quarter', '2025-12-31'], ['no day', null]])('refuses another last day: %s', async (_, through) => expect(await attempt(prior({ through }))).toMatch(/up to the last day of an auditfile that ends inside its period/));

  it('refuses them on a quarter without the end of an auditfile', async () => {
    for (const through of ['2025-11-30', '2026-02-28']) expect(await attempt(prior({ through }), LINES, { year: 2026, quarter: 1 })).toMatch(/up to the last day of an auditfile that ends inside its period/);
  });

  it('refuses figures that are not valid', async () => {
    const { '4b': _, ...incomplete } = rubrics;
    const invalid = [
      { rubrics: incomplete }, { source: 'guess' }, { rubrics: undefined },
      { rubrics: { ...rubrics, '1a': { baseCents: 10000, vatCents: '2100' } } }, { rubrics: { ...rubrics, '1a': { baseCents: 0.5, vatCents: 2100 } } },
      { rubrics: { ...rubrics, '5b': { baseCents: 1, vatCents: 500 } } }, { rubrics: { ...rubrics, '3b': { baseCents: 0, vatCents: 1 } } },
    ];
    for (const o of invalid) expect([o, await attempt(prior(o))]).toEqual([o, expect.stringMatching(/figures of the previous package in VAT return .* are not valid/)]);
  });
});
