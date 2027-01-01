import { describe, expect, it } from 'vitest';
import { isBalanced } from './journal';
import {
  VatClosingError,
  buildVatClosing,
  buildYearClosing,
  quarterOf,
  quarterRange,
  quartersToClose,
  roundEuro,
  roundVatReturn,
  shiftDate,
} from './vat-closing';
import { sumByRubric } from './vat-report';

const ACCOUNTS = { vatPayable: 'P1500', vatReceivable: 'R1400', vatSettlement: 'S1550', vatRounding: 'X4930' };

describe('roundEuro (B9: whole euros, in our favour)', () => {
  it.each([
    [0, 'down', 0],
    [0, 'up', 0],
    [12345, 'down', 12300],
    [12345, 'up', 12400],
    [12399, 'down', 12300],
    [12300, 'down', 12300],
    [12300, 'up', 12300],
    [1, 'up', 100],
    [99, 'down', 0],
    // Negative amounts (T26: a minus sign before the amount): down is towards minus infinity.
    [-1050, 'down', -1100],
    [-1050, 'up', -1000],
    [-1000, 'down', -1000],
    [-1, 'down', -100],
    [-99, 'up', 0],
    [-100, 'up', -100],
  ] as const)('%i %s -> %i', (cents, dir, expected) => {
    expect(roundEuro(cents, dir)).toBe(expected);
  });

  it('never returns -0', () => {
    expect(Object.is(roundEuro(-99, 'up'), 0)).toBe(true);
  });

  it('refuses non-integer cents', () => {
    expect(() => roundEuro(1.5, 'down')).toThrow();
  });
});

describe('roundVatReturn', () => {
  it('rounds revenue and VAT due down, input VAT up, and computes 5a and the total from the rounded rubrics', () => {
    const totals = sumByRubric([
      { amountCents: -100099, vatRubric: '1a', vatComponent: 'base' },
      { amountCents: -21021, vatRubric: '1a', vatComponent: 'vat' },
      { amountCents: -5050, vatRubric: '1b', vatComponent: 'base' },
      { amountCents: -455, vatRubric: '1b', vatComponent: 'vat' },
      { amountCents: -40099, vatRubric: '3b', vatComponent: 'base' },
      { amountCents: 8050, vatRubric: '4b', vatComponent: 'base' },
      { amountCents: -1691, vatRubric: '4b', vatComponent: 'vat' },
      { amountCents: 1691, vatRubric: '5b', vatComponent: 'vat' },
      { amountCents: 4201, vatRubric: '5b', vatComponent: 'vat' },
    ]);
    const r = roundVatReturn(totals);
    expect(r.rubrics['1a']).toEqual({ exact: { baseCents: 100099, vatCents: 21021 }, rounded: { baseCents: 100000, vatCents: 21000 } });
    expect(r.rubrics['1b']).toEqual({ exact: { baseCents: 5050, vatCents: 455 }, rounded: { baseCents: 5000, vatCents: 400 } });
    expect(r.rubrics['3b'].rounded).toEqual({ baseCents: 40000, vatCents: 0 });
    expect(r.rubrics['4b'].rounded).toEqual({ baseCents: 8000, vatCents: 1600 });
    expect(r.rubrics['5b']).toEqual({ exact: { baseCents: 0, vatCents: 5892 }, rounded: { baseCents: 0, vatCents: 5900 } });
    // 5a from the rounded rubrics: 210 + 4 + 16 = 230 (exact 231,67).
    expect(r.due5a).toEqual({ exactCents: 23167, roundedCents: 23000 });
    expect(r.input5b).toEqual({ exactCents: 5892, roundedCents: 5900 });
    expect(r.total).toEqual({ exactCents: 17275, roundedCents: 17100 });
  });

  it('a negative rubric (more credit notes than invoices) rounds towards more refund', () => {
    const r = roundVatReturn(sumByRubric([
      { amountCents: 5050, vatRubric: '1a', vatComponent: 'base' },
      { amountCents: 1061, vatRubric: '1a', vatComponent: 'vat' },
    ]));
    expect(r.rubrics['1a'].rounded).toEqual({ baseCents: -5100, vatCents: -1100 });
    expect(r.total).toEqual({ exactCents: -1061, roundedCents: -1100 });
  });

  it('a negative 5b (a purchase credit note) rounds up, towards less to pay', () => {
    const r = roundVatReturn(sumByRubric([{ amountCents: -1061, vatRubric: '5b', vatComponent: 'vat' }]));
    expect(r.input5b).toEqual({ exactCents: -1061, roundedCents: -1000 });
    expect(r.total).toEqual({ exactCents: 1061, roundedCents: 1000 });
  });

  it('the rounded total is never more than the exact total (B9: rounding is in our favour)', () => {
    const values = [-25099, -10001, -1, 0, 1, 49, 50, 99, 100, 101, 12345, 99999];
    for (const a of values) {
      for (const b of values) {
        const r = roundVatReturn(sumByRubric([
          { amountCents: -a, vatRubric: '1a', vatComponent: 'vat' },
          { amountCents: -b, vatRubric: '2a', vatComponent: 'vat' },
          { amountCents: b, vatRubric: '5b', vatComponent: 'vat' },
        ]));
        expect(r.total.roundedCents).toBeLessThanOrEqual(r.total.exactCents);
        expect(r.total.exactCents - r.total.roundedCents).toBeLessThan(300);
        expect(Math.abs(r.total.roundedCents % 100)).toBe(0);
      }
    }
  });

  it('an empty quarter is all zero', () => {
    const r = roundVatReturn(sumByRubric([]));
    expect(r.total).toEqual({ exactCents: 0, roundedCents: 0 });
    expect(r.rubrics['1a'].rounded).toEqual({ baseCents: 0, vatCents: 0 });
  });
});

/** The quarter's lines on the VAT accounts, as the journal holds them. */
const sale = (base: number, vat: number) => [
  { amountCents: -base, vatRubric: '1a', vatComponent: 'base', account: 'other' },
  { amountCents: -vat, vatRubric: '1a', vatComponent: 'vat', account: 'vat_payable' },
] as const;
const purchase = (vat: number) => [{ amountCents: vat, vatRubric: '5b', vatComponent: 'vat', account: 'vat_receivable' }] as const;
const euReverse = (base: number, vat: number) => [
  { amountCents: base, vatRubric: '4b', vatComponent: 'base', account: 'other' },
  { amountCents: -vat, vatRubric: '4b', vatComponent: 'vat', account: 'vat_payable' },
  { amountCents: vat, vatRubric: '5b', vatComponent: 'vat', account: 'vat_receivable' },
] as const;

describe('buildVatClosing (PLAN.md 7, last row; B9)', () => {
  it.each([
    {
      name: 'payable with a rounding gain',
      lines: [...sale(100099, 21021), ...purchase(4201)],
      expected: [
        { accountId: 'P1500', amountCents: 21021 },
        { accountId: 'R1400', amountCents: -4201 },
        { accountId: 'S1550', amountCents: -16700 },
        { accountId: 'X4930', amountCents: -120 },
      ],
      payable: 16700,
    },
    {
      name: 'refund: Btw-afdracht is a receivable (debit)',
      lines: [...sale(10000, 2100), ...purchase(10050)],
      expected: [
        { accountId: 'P1500', amountCents: 2100 },
        { accountId: 'R1400', amountCents: -10050 },
        { accountId: 'S1550', amountCents: 8000 },
        { accountId: 'X4930', amountCents: -50 },
      ],
      // 21 - ceil(100,50) = 21 - 101 = -80: we get 80 back, exact 79,50.
      payable: -8000,
    },
    {
      name: 'exact euros: no rounding line',
      lines: [...sale(10000, 2100), ...purchase(1100)],
      expected: [
        { accountId: 'P1500', amountCents: 2100 },
        { accountId: 'R1400', amountCents: -1100 },
        { accountId: 'S1550', amountCents: -1000 },
      ],
      payable: 1000,
    },
    {
      name: 'reverse charge only: payable and receivable cancel, rounding goes both ways',
      lines: [...euReverse(8050, 1691)],
      expected: [
        { accountId: 'P1500', amountCents: 1691 },
        { accountId: 'R1400', amountCents: -1691 },
        { accountId: 'S1550', amountCents: 100 },
        { accountId: 'X4930', amountCents: -100 },
      ],
      // 4b: floor(16,91) = 16; 5b: ceil(16,91) = 17: one euro back.
      payable: -100,
    },
    {
      name: 'only input VAT below a euro',
      lines: [...purchase(37)],
      expected: [
        { accountId: 'R1400', amountCents: -37 },
        { accountId: 'S1550', amountCents: 100 },
        { accountId: 'X4930', amountCents: -63 },
      ],
      payable: -100,
    },
  ])('$name', ({ lines, expected, payable }) => {
    const r = buildVatClosing({ lines, accounts: ACCOUNTS });
    expect(r.lines.map((l) => ({ accountId: l.accountId, amountCents: l.amountCents }))).toEqual(expected);
    expect(r.vatReturn.total.roundedCents).toBe(payable);
    expect(r.payableCents).toBe(payable);
    expect(isBalanced(r.lines)).toBe(true);
    // After closing, the VAT accounts are 0 for this quarter's postings.
    const all = [...lines.map((l) => ({ accountId: l.account === 'vat_payable' ? 'P1500' : l.account === 'vat_receivable' ? 'R1400' : 'other', amountCents: l.amountCents })), ...r.lines];
    for (const acc of ['P1500', 'R1400']) expect(all.filter((l) => l.accountId === acc).reduce((a, l) => a + l.amountCents, 0)).toBe(0);
    // The rounding difference is never a cost (in our favour).
    expect(r.roundingCents).toBeLessThanOrEqual(0);
  });

  it('closing lines carry no VAT rubric, so the VAT lock does not block them', () => {
    const r = buildVatClosing({ lines: [...sale(10000, 2100)], accounts: ACCOUNTS });
    for (const l of r.lines) expect(l.vatRubric ?? null).toBeNull();
  });

  it('an empty quarter gives no entry', () => {
    const r = buildVatClosing({ lines: [], accounts: ACCOUNTS });
    expect(r.lines).toEqual([]);
    expect(r.payableCents).toBe(0);
  });

  it('a VAT account posting without rubric is refused: the return would not match the accounts', () => {
    const lines = [...sale(10000, 2100), { amountCents: -500, vatRubric: null, vatComponent: null, account: 'vat_payable' as const }];
    expect(() => buildVatClosing({ lines, accounts: ACCOUNTS })).toThrow(VatClosingError);
  });

  it('a VAT amount on another account is refused', () => {
    const lines = [{ amountCents: -2100, vatRubric: '1a', vatComponent: 'vat', account: 'other' }, { amountCents: 2100, vatRubric: null, vatComponent: null, account: 'other' }] as const;
    expect(() => buildVatClosing({ lines, accounts: ACCOUNTS })).toThrow(/VAT accounts/);
  });
});

describe('buildVatClosing with corrections that go along (B251)', () => {
  const eu = (base: number) => [{ amountCents: -base, vatRubric: '3b', vatComponent: 'base', account: 'other' }] as const;

  it('the return is the quarter plus the corrections, and both parts are given per rubric', () => {
    const r = buildVatClosing({ lines: [...sale(100000, 21000), ...purchase(4250)], corrections: [...sale(5000, 1050), ...purchase(8400)], accounts: ACCOUNTS });
    expect(r.vatReturn.rubrics['1a']).toEqual({ exact: { baseCents: 105000, vatCents: 22050 }, rounded: { baseCents: 105000, vatCents: 22000 } });
    expect(r.vatReturn.rubrics['5b'].exact.vatCents).toBe(12650);
    expect(r.parts?.['1a']).toEqual({ quarter: { baseCents: 100000, vatCents: 21000 }, corrections: { baseCents: 5000, vatCents: 1050 } });
    expect(r.parts?.['5b']).toEqual({ quarter: { baseCents: 0, vatCents: 4250 }, corrections: { baseCents: 0, vatCents: 8400 } });
    expect(r.parts?.['4b']).toEqual({ quarter: { baseCents: 0, vatCents: 0 }, corrections: { baseCents: 0, vatCents: 0 } });
    // 220 - 127 = 93, exact 94.00.
    expect(r.payableCents).toBe(9300);
    expect(r.lines.map((l) => [l.accountId, l.amountCents])).toEqual([['P1500', 22050], ['R1400', -12650], ['S1550', -9300], ['X4930', -100]]);
    expect(isBalanced(r.lines)).toBe(true);
  });

  it('3b of a correction stays out of the return, 3b of the quarter does not (B253)', () => {
    const r = buildVatClosing({ lines: [...sale(10000, 2100), ...eu(30000)], corrections: [...eu(50000), ...purchase(1000)], accounts: ACCOUNTS });
    expect(r.vatReturn.rubrics['3b'].exact.baseCents).toBe(30000);
    expect(r.parts?.['3b']).toEqual({ quarter: { baseCents: 30000, vatCents: 0 }, corrections: { baseCents: 0, vatCents: 0 } });
    expect(r.payableCents).toBe(1100);
  });

  it('without corrections the result is that of the quarter alone', () => {
    const lines = [...sale(100099, 21021), ...purchase(4201)];
    const alone = buildVatClosing({ lines, accounts: ACCOUNTS });
    expect(alone).not.toHaveProperty('parts');
    expect(buildVatClosing({ lines, corrections: [], accounts: ACCOUNTS })).toMatchObject(alone);
  });

  it('a mismatch in the corrections is refused, also when one in the quarter cancels it', () => {
    const stray = (amountCents: number) => ({ amountCents, vatRubric: null, vatComponent: null, account: 'vat_payable' }) as const;
    expect(() => buildVatClosing({ lines: [...sale(10000, 2100)], corrections: [stray(-500)], accounts: ACCOUNTS })).toThrow(VatClosingError);
    expect(() => buildVatClosing({ lines: [stray(500)], corrections: [stray(-500)], accounts: ACCOUNTS })).toThrow(VatClosingError);
  });
});

describe('quarters', () => {
  it.each([
    ['2026-01-01', 2026, 1, '2026-01-01', '2026-03-31'],
    ['2026-03-31', 2026, 1, '2026-01-01', '2026-03-31'],
    ['2026-04-01', 2026, 2, '2026-04-01', '2026-06-30'],
    ['2026-08-15', 2026, 3, '2026-07-01', '2026-09-30'],
    ['2028-12-31', 2028, 4, '2028-10-01', '2028-12-31'],
  ] as const)('%s is in %i Q%i', (date, year, quarter, start, end) => {
    expect(quarterOf(date)).toEqual({ year, quarter, start, end });
    expect(quarterRange(year, quarter)).toEqual({ start, end });
  });

  it('shiftDate crosses months, years and leap days', () => {
    expect(shiftDate('2026-04-01', -1)).toBe('2026-03-31');
    expect(shiftDate('2027-01-01', -1)).toBe('2026-12-31');
    expect(shiftDate('2028-02-28', 1)).toBe('2028-02-29');
    expect(shiftDate('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('quartersToClose: the quarters of a year from the bookkeeping start', () => {
    expect(quartersToClose(2026, null).map((q) => q.quarter)).toEqual([1, 2, 3, 4]);
    expect(quartersToClose(2026, '2026-01-01').map((q) => q.quarter)).toEqual([1, 2, 3, 4]);
    expect(quartersToClose(2026, '2026-05-10').map((q) => q.quarter)).toEqual([2, 3, 4]);
    expect(quartersToClose(2026, '2025-11-01').map((q) => q.quarter)).toEqual([1, 2, 3, 4]);
    expect(quartersToClose(2026, '2027-01-01')).toEqual([]);
  });
});

describe('buildYearClosing (PLAN.md 5.6: result and private accounts to equity)', () => {
  const acc = (accountId: string, type: string, balanceCents: number, systemRole: string | null = null) => ({ accountId, type, systemRole, balanceCents });

  it('a profit and private withdrawals go to equity; balance sheet accounts stay', () => {
    const r = buildYearClosing({
      equityAccountId: 'E0500',
      balances: [
        acc('B1000', 'asset', 500000),
        acc('L1550', 'liability', -16700),
        acc('E0500', 'equity', -100000, 'equity'),
        acc('R8000', 'revenue', -1000000),
        acc('R8100', 'revenue', -400000),
        acc('K4210', 'expense', 120000),
        acc('K4930', 'expense', -120, 'vat_rounding'),
        acc('P0510', 'equity', -50000, 'private_deposits'),
        acc('P0520', 'equity', 300000, 'private_withdrawals'),
        acc('P0530', 'equity', 80000),
        acc('Z4900', 'expense', 0),
      ],
    });
    expect(r.resultCents).toBe(1280120);
    expect(r.privateCents).toBe(330000);
    expect(r.lines).toEqual([
      { accountId: 'R8000', amountCents: 1000000, description: 'Afsluiting boekjaar' },
      { accountId: 'R8100', amountCents: 400000, description: 'Afsluiting boekjaar' },
      { accountId: 'K4210', amountCents: -120000, description: 'Afsluiting boekjaar' },
      { accountId: 'K4930', amountCents: 120, description: 'Afsluiting boekjaar' },
      { accountId: 'P0510', amountCents: 50000, description: 'Afsluiting boekjaar' },
      { accountId: 'P0520', amountCents: -300000, description: 'Afsluiting boekjaar' },
      { accountId: 'P0530', amountCents: -80000, description: 'Afsluiting boekjaar' },
      { accountId: 'E0500', amountCents: -950120, description: 'Resultaat en privé naar eigen vermogen' },
    ]);
    expect(isBalanced(r.lines)).toBe(true);
  });

  it('a loss debits equity', () => {
    const r = buildYearClosing({ equityAccountId: 'E', balances: [acc('R', 'revenue', -10000), acc('K', 'expense', 25000)] });
    expect(r.resultCents).toBe(-15000);
    expect(r.lines.at(-1)).toMatchObject({ accountId: 'E', amountCents: 15000 });
  });

  it('a result of exactly 0 with balances still closes the accounts', () => {
    const r = buildYearClosing({ equityAccountId: 'E', balances: [acc('R', 'revenue', -10000), acc('K', 'expense', 10000)] });
    expect(r.lines.map((l) => l.accountId)).toEqual(['R', 'K']);
    expect(isBalanced(r.lines)).toBe(true);
  });

  it('nothing to close gives no entry', () => {
    expect(buildYearClosing({ equityAccountId: 'E', balances: [acc('B', 'asset', 100), acc('L', 'liability', -100)] }).lines).toEqual([]);
  });
});
