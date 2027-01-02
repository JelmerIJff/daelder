import { describe, expect, it } from 'vitest';
import { BankBookingError, type BankBookingAccounts, type BankBookingSpec, type ItemToSettle, allocatePayment, bankBookingWarnings, buildBankBookingEntry, creditItem, creditWarnings, differenceHandlingsFor, directCodeRefusal, earlyPaymentWarnings, splitRest } from './bank-booking';
import { isBalanced } from './journal';
import { STANDARD_VAT_CODES } from './seed-data';
import { vatCodeMap } from './vat';
import { type VatSetting } from './vat-period';

const codes = vatCodeMap(STANDARD_VAT_CODES);
const accounts: BankBookingAccounts = {
  vatPayable: 'BTW_TB',
  vatReceivable: 'BTW_TV',
  vatSettlement: 'BTW_AFDR',
  privateDeposits: 'PRIVE_ST',
  privateWithdrawals: 'PRIVE_OP',
  transfers: 'KRUIS',
};
const rows = (lines: { accountId: string; amountCents: number; vatRubric?: string | null; vatComponent?: string | null; itemKey?: string }[]) =>
  lines.map((l) => [l.accountId, l.amountCents, l.vatRubric ?? null, l.vatComponent ?? null, l.itemKey ?? null]);

/** A document of its own date, later the further on it stands in a list. */
const item = (key: string, openCents: number, totalCents = openCents, day = 1): ItemToSettle => ({ key, label: `verkoopfactuur ${key}`, openCents, totalCents, date: `2026-01-${String(day).padStart(2, '0')}`, number: key });
const itemList = (items: readonly (readonly [string, number])[]) => items.map(([key, openCents], i) => item(key, openCents, openCents, i + 1));

describe('allocatePayment', () => {
  it.each([
    ['exact payment of one item', 12100, [['a', 12100]], 'leave_open', [['a', 12100]], 0],
    ['exact payment of two items', 17100, [['a', 12100], ['b', 5000]], 'leave_open', [['a', 12100], ['b', 5000]], 0],
    ['partial payment, rest stays open, in the given order', 13000, [['a', 12100], ['b', 5000]], 'leave_open', [['a', 12100], ['b', 900]], 0],
    ['partial payment of one item', 5000, [['a', 12100]], 'leave_open', [['a', 5000]], 0],
    ['underpayment written off as payment difference', 12000, [['a', 12100]], 'payment_difference', [['a', 12100]], -100],
    ['overpayment as payment difference', 12200, [['a', 12100]], 'payment_difference', [['a', 12100]], 100],
    ['fx difference on a purchase paid in euro', -12350, [['p', -12100]], 'fx_difference', [['p', -12100]], -250],
    ['purchase paid exactly', -2420, [['p', -2420]], 'leave_open', [['p', -2420]], 0],
    ['invoice and credit note netted', 10000, [['a', 12100], ['c', -2100]], 'leave_open', [['a', 12100], ['c', -2100]], 0],
    ['invoice and credit note, partial: credit note first', 5000, [['a', 12100], ['c', -2100]], 'leave_open', [['a', 7100], ['c', -2100]], 0],
    ['overpayment kept as a credit (B284)', 13000, [['a', 12100]], 'keep_credit', [['a', 13000]], 0],
    ['overpayment of two invoices: the credit on the last one', 18000, [['a', 12100], ['b', 5000]], 'keep_credit', [['a', 12100], ['b', 5900]], 0],
    ['overpayment with a credit note as the last one: the credit on the invoice', 12000, [['a', 12100], ['c', -2100]], 'keep_credit', [['a', 14100], ['c', -2100]], 0],
    ['purchase paid too much, kept as a credit', -2500, [['p', -2420]], 'keep_credit', [['p', -2500]], 0],
    ['a credit that is paid back', -900, [['a', -900]], 'leave_open', [['a', -900]], 0],
    ['a credit settled with a later invoice', 9100, [['b', 10000], ['a', -900]], 'leave_open', [['b', 10000], ['a', -900]], 0],
    ['nothing too much after all', 12100, [['a', 12100]], 'keep_credit', [['a', 12100]], 0],
  ] as const)('%s', (_n, amount, items, handling, allocations, difference) => {
    const r = allocatePayment(amount, itemList(items), handling);
    expect(r.allocations.map((a) => [a.key, a.amountCents])).toEqual(allocations);
    expect(r.differenceCents).toBe(difference);
    expect(r.allocations.reduce((s, a) => s + a.amountCents, 0) + r.differenceCents).toBe(amount);
  });

  it.each([
    ['overpayment left open, and names what can be done', 13000, [['a', 12100]], 'leave_open', /meer betaald.*tegoed.*betalingsverschil.*kies meer/],
    ['a credit when less is paid', 12000, [['a', 12100]], 'keep_credit', /niet meer betaald/],
    ['payment in the other direction', -12100, [['a', 12100]], 'leave_open', /richting/],
    ['no items', 100, [], 'leave_open', /Kies/],
    ['the same item twice', 100, [['a', 50], ['a', 50]], 'leave_open', /twee keer/],
    ['an item without open amount', 100, [['a', 0]], 'leave_open', /niets open/],
    ['items netting to zero', 100, [['a', 100], ['c', -100]], 'leave_open', /richting/],
  ] as const)('refuses %s', (_n, amount, items, handling, message) => {
    expect(() => allocatePayment(amount, itemList(items), handling)).toThrow(BankBookingError);
    expect(() => allocatePayment(amount, itemList(items), handling)).toThrow(message);
  });
});

describe('creditItem (B284)', () => {
  const items = itemList([['a', 12100], ['b', 5000], ['c', -2100]]);
  it('the latest document in the direction of the payment gets the credit, and `allocatePayment` says how much', () => {
    expect(creditItem(16000, items)?.key).toBe('b');
    expect(creditItem(15000, items)).toBeUndefined();
    expect(creditItem(14000, items)).toBeUndefined();
    expect(creditItem(-3000, items)).toBeUndefined();
    expect(creditItem(-3000, items.slice(2))?.key).toBe('c');
    expect(allocatePayment(16000, items, 'keep_credit').credit).toEqual({ key: 'b', amountCents: 1000 });
    expect(allocatePayment(-2500, itemList([['p', -2420]]), 'keep_credit').credit).toEqual({ key: 'p', amountCents: -80 });
    expect(allocatePayment(15000, items, 'keep_credit').credit).toBeNull();
    expect(allocatePayment(16000, items, 'payment_difference').credit).toBeNull();
  });

  const paid = item('paid', 0, 12100);
  it('a document with nothing open takes the whole payment, or what is left after the open ones', () => {
    expect(allocatePayment(12100, [paid], 'keep_credit')).toEqual({ allocations: [{ key: 'paid', amountCents: 12100 }], differenceCents: 0, credit: { key: 'paid', amountCents: 12100 } });
    expect(allocatePayment(-900, [item('p', 0, -900)], 'keep_credit').allocations).toEqual([{ key: 'p', amountCents: -900 }]);
    for (const order of [[paid, items[1]!], [items[1]!, paid]]) {
      expect(new Map(allocatePayment(17100, order, 'keep_credit').allocations.map((x) => [x.key, x.amountCents]))).toEqual(new Map([['paid', 12100], ['b', 5000]]));
    }
  });

  it('a document with a credit on it can be paid too much again', () => {
    expect(allocatePayment(12100, [item('a', -900, 12100)], 'keep_credit')).toEqual({ allocations: [{ key: 'a', amountCents: 12100 }], differenceCents: 0, credit: { key: 'a', amountCents: 13000 } });
  });

  it.each([
    ['another choice, and names the credit', 12100, [paid], 'leave_open', /niets open.*tegoed/],
    ['a payment difference on a paid document', 12100, [paid], 'payment_difference', /niets open/],
    ['money in the other direction', -12100, [paid], 'keep_credit', /^Op verkoopfactuur paid staat niets open\. Dat stuk kan niet mee/],
    ['a second paid document', 12100, [{ ...paid, key: 'x', label: 'verkoopfactuur x', number: 'x' }, paid], 'keep_credit', /^Op verkoopfactuur paid staat niets open/],
    ['a paid document when nothing is left for it', 5000, [paid, items[1]!], 'keep_credit', /niets open/],
    ['a paid document next to a credit that is paid back', -900, [item('p', 0, 5000), item('x', -900, 12100)], 'leave_open', /^Op verkoopfactuur p staat niets open\. Dat stuk kan niet mee/],
    ['the same with the difference written off', -900, [item('p', 0, 5000), item('x', -900, 12100)], 'payment_difference', /^Op verkoopfactuur p staat niets open/],
    ['a paid document when the credit goes to another one', 500, [item('p', 0, 5000), item('x', -900, 12100)], 'keep_credit', /^Op verkoopfactuur p staat niets open\. Dat stuk kan niet mee/],
  ] as const)('refuses %s', (_n, amount, list, handling, message) => {
    for (const order of [list, [...list].reverse()]) expect(() => allocatePayment(amount, order, handling)).toThrow(message);
  });

  it.each([
    ['a sales invoice', -1500, item('x', -900, 12100)],
    ['a purchase document', 1500, item('x', 900, -12100)],
    ['a sales credit note', 1500, item('x', 900, -2100)],
  ] as const)('a payment back of more than the credit on %s is no new credit', (_n, amount, credit) => {
    expect(creditItem(amount, [credit])).toBeUndefined();
    for (const handling of ['keep_credit', 'leave_open'] as const) {
      expect(() => allocatePayment(amount, [credit], handling)).toThrow(/tegoed van EUR 9,00.*EUR 15,00 terugbetaald.*rest van EUR 6,00 als betalingsverschil.*andere rekening/);
    }
    expect(allocatePayment(amount, [credit], 'payment_difference')).toMatchObject({ allocations: [{ key: 'x', amountCents: credit.openCents }], differenceCents: amount - credit.openCents });
  });

  it('two credits that are paid back together name what they come to', () => {
    expect(() => allocatePayment(-2000, [item('x', -900, 12100), item('y', -500, 5000)], 'keep_credit')).toThrow(/tegoed van samen EUR 14,00.*rest van EUR 6,00/);
  });

  it('a credit note that is paid back too much is a credit of ours', () => {
    expect(allocatePayment(-2500, [item('c', -2100)], 'keep_credit').credit).toEqual({ key: 'c', amountCents: -400 });
  });

  it.each([
    ['the document that has a credit already, also when it is older', 500, [item('x', -900, 12100, 1), item('y', 300, 2000, 9)], { x: 200, y: 300 }, 'x'],
    ['the one with the latest date', 18000, [item('b', 5000, 5000, 2), item('a', 12100, 12100, 1)], { a: 12100, b: 5900 }, 'b'],
    ['the highest number on the same date', 18000, [item('2026-0009', 5000), item('2026-0010', 12100)], { '2026-0009': 5000, '2026-0010': 13000 }, '2026-0010'],
    ['the latest of two with a credit', 1000, [item('x', -900, 12100, 1), item('y', -300, 2000, 9)], { x: -900, y: 1900 }, 'y'],
    ['a paid document that is chosen with an open one, also when it is older', 12600, [item('p', 0, 12100, 1), item('a', 12100, 12100, 9)], { p: 500, a: 12100 }, 'p'],
  ] as const)('whatever the order, the credit lands on %s', (_n, amount, list, allocations, key) => {
    for (const order of [list, [...list].reverse()]) {
      expect(creditItem(amount, order)?.key).toBe(key);
      const r = allocatePayment(amount, order, 'keep_credit');
      expect(Object.fromEntries(r.allocations.map((a) => [a.key, a.amountCents]))).toEqual(allocations);
      expect(r.credit?.key).toBe(key);
    }
  });

  it('two documents of one date without a number: still the same one in any order', () => {
    const [a, b] = [{ ...item('a', 100), number: null }, { ...item('b', 100), number: null }];
    expect(creditItem(300, [a, b])?.key).toBe(creditItem(300, [b, a])?.key);
  });
});

describe('differenceHandlingsFor: only what `allocatePayment` accepts (B284)', () => {
  const a = item('a', 12100);
  const paid = item('p', 0, 12100);
  const credit = item('x', -900, 12100);
  it.each([
    ['nothing differs', 12100, [a], []],
    ['less is paid', 12000, [a], ['leave_open', 'payment_difference', 'fx_difference']],
    ['more is paid', 12600, [a], ['keep_credit', 'payment_difference', 'fx_difference']],
    ['more is paid, with a paid document', 12600, [a, paid], ['keep_credit']],
    ['only a paid document', 12100, [paid], ['keep_credit']],
    ['a credit that grows', 500, [credit, item('y', 300, 2000)], ['keep_credit']],
    ['more is paid back than the credit', -1500, [credit], ['payment_difference', 'fx_difference']],
    ['a part of the credit is paid back', -500, [credit], ['leave_open', 'payment_difference', 'fx_difference']],
  ] as const)('%s', (_n, amount, items, expected) => {
    expect(differenceHandlingsFor(amount, items)).toEqual(expected);
    for (const handling of expected) expect(() => allocatePayment(amount, items, handling)).not.toThrow();
  });
});

describe('a split booking (B283)', () => {
  type SplitLine = Extract<BankBookingSpec, { type: 'split' }>['lines'][number];
  const line = (accountId: string, amountCents: number, vatCode: string | null = null, description?: string): SplitLine => ({ accountId, amountCents, vatCode, ...(description ? { description } : {}) });
  const split = (amountCents: number, lines: SplitLine[]) => buildBankBookingEntry({ amountCents, bankAccountId: 'BANK', codes, accounts, booking: { type: 'split', lines } });

  it('interest and repayment in one debit: D Interest; D Loan; C Bank', () => {
    expect(rows(split(-50_000, [line('RENTE', 12_345), line('LENING', 37_655)]))).toEqual([['BANK', -50_000, null, null, null], ['RENTE', 12_345, null, null, null], ['LENING', 37_655, null, null, null]]);
  });

  it('a payout of 95 that is 100 turnover minus 5 costs: a negative line goes against the transaction', () => {
    expect(rows(split(9500, [line('OMZET', 10_000), line('KOSTEN', -500)]))).toEqual([['BANK', 9500, null, null, null], ['OMZET', -10_000, null, null, null], ['KOSTEN', 500, null, null, null]]);
  });

  it('the VAT is taken out of each line by its own code, with its description', () => {
    expect(rows(split(10_890, [line('OMZET', 12_100, 'V21', 'Verkopen'), line('KOSTEN', -1210, 'I21')]))).toEqual([
      ['BANK', 10_890, null, null, null],
      ['OMZET', -10_000, '1a', 'base', null],
      ['BTW_TB', -2100, '1a', 'vat', null],
      ['KOSTEN', 1000, null, null, null],
      ['BTW_TV', 210, '5b', 'vat', null],
    ]);
    expect(split(10_890, [line('OMZET', 12_100, 'V21', 'Verkopen'), line('KOSTEN', -1210, 'I21')]).map((l) => l.description ?? null)).toEqual([null, 'Verkopen', 'Verkopen', null, null]);
    expect(rows(split(-20_000, [line('SOFTWARE', 10_000, 'IEUD'), line('BANKKOSTEN', 10_000, 'IGEEN')])).slice(1)).toEqual([
      ['SOFTWARE', 10_000, '4b', 'base', null],
      ['BTW_TV', 2100, '5b', 'vat', null],
      ['BTW_TB', -2100, '4b', 'vat', null],
      ['BANKKOSTEN', 10_000, null, null, null],
    ]);
  });

  it('each line stays a line of its own, also on the same account', () => {
    expect(rows(split(-300, [line('K', 100), line('K', 200)]))).toEqual([['BANK', -300, null, null, null], ['K', 100, null, null, null], ['K', 200, null, null, null]]);
  });

  it('a line is booked as a direct booking of its amount, and every entry is balanced', () => {
    for (const amount of [-1, -5, -12_101, 7, 99_999]) {
      for (const vatCode of amount < 0 ? ['I21', 'I9', 'IGEEN', 'IEUD', null] : ['V21', 'V9', 'V0', null]) {
        const direct = buildBankBookingEntry({ amountCents: amount, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'K', vatCode } });
        const entry = split(amount * 3, [line('K', Math.abs(amount), vatCode), line('REST', Math.abs(amount) * 2)]);
        expect(isBalanced(entry)).toBe(true);
        expect(rows(entry).slice(1, -1)).toEqual(rows(direct).slice(1));
      }
    }
  });

  it.each([
    ['one line', 100, [line('a', 100)], /minstens 2 en hooguit 20 regels/],
    ['more than 20 lines', 2100, Array.from({ length: 21 }, () => line('a', 100)), /minstens 2 en hooguit 20 regels/],
    ['a line of zero', 100, [line('a', 100), line('b', 0)], /regel van EUR 0,00/],
    ['less than the transaction', -10_000, [line('a', 4000), line('b', 5900)], /Er is nog EUR 1,00 te verdelen/],
    ['more than the transaction', 10_000, [line('a', 4000), line('b', 6100)], /EUR 1,00 te veel verdeeld/],
    ['the amounts with the sign of the bank', -10_000, [line('a', -4000), line('b', -6000)], /Er is nog EUR 200,00 te verdelen/],
    ['an unknown code', 100, [line('a', 50, 'X99'), line('b', 50)], /Onbekende btw-code X99/],
  ] as const)('refuses %s', (_n, amount, lines, message) => {
    expect(() => split(amount, [...lines])).toThrow(BankBookingError);
    expect(() => split(amount, [...lines])).toThrow(message);
  });

  it('what is left to divide, positive as long as it is too little', () => {
    expect(splitRest(-10_000, [4000, 5900])).toBe(100);
    expect(splitRest(9500, [10_000, -500])).toBe(0);
    expect(splitRest(9500, [10_000])).toBe(-500);
    expect(splitRest(9500, [])).toBe(9500);
  });

  it('warns as a direct booking does, for each code on its lines and each text once', () => {
    const warn = (...vatCodes: (string | null)[]) => bankBookingWarnings({ type: 'split', vatCodes, codes }).map((w) => w.code);
    expect(warn('V21', 'I21', null)).toEqual(['revenue_without_invoice', 'vat_without_document']);
    expect(warn('I21', 'I9', 'I21')).toEqual(['vat_without_document']);
    expect(warn(null, 'IGEEN')).toEqual([]);
    const texts = bankBookingWarnings({ type: 'split', vatCodes: ['I21', 'IEUD'], codes }).map((w) => w.message);
    expect(texts).toEqual([...bankBookingWarnings({ type: 'direct', vatCode: 'I21', codes }), ...bankBookingWarnings({ type: 'direct', vatCode: 'IEUD', codes })].map((w) => w.message));
  });
});

describe('buildBankBookingEntry: a journal entry for every booking type (PLAN.md 7)', () => {
  it('match: received payment of a sales invoice. D Bank; C Debtors', () => {
    const e = buildBankBookingEntry({ amountCents: 12100, bankAccountId: 'BANK', codes, accounts, booking: { type: 'match', allocations: [{ key: 'inv', accountId: 'DEB', amountCents: 12100 }] } });
    expect(rows(e)).toEqual([['BANK', 12100, null, null, null], ['DEB', -12100, null, null, 'inv']]);
  });

  it('match: paid purchase document. D Creditors; C Bank', () => {
    const e = buildBankBookingEntry({ amountCents: -2420, bankAccountId: 'BANK', codes, accounts, booking: { type: 'match', allocations: [{ key: 'p', accountId: 'CRED', amountCents: -2420 }] } });
    expect(rows(e)).toEqual([['BANK', -2420, null, null, null], ['CRED', 2420, null, null, 'p']]);
  });

  it('match with a payment difference: the difference on the difference account', () => {
    const e = buildBankBookingEntry({
      amountCents: 12000,
      bankAccountId: 'BANK',
      codes,
      accounts,
      booking: { type: 'match', allocations: [{ key: 'inv', accountId: 'DEB', amountCents: 12100 }], difference: { accountId: 'BETVERSCH', amountCents: -100 } },
    });
    expect(rows(e)).toEqual([['BANK', 12000, null, null, null], ['DEB', -12100, null, null, 'inv'], ['BETVERSCH', 100, null, null, null]]);
  });

  it('match with two items and a credit note keeps one line per item', () => {
    const e = buildBankBookingEntry({
      amountCents: 10000,
      bankAccountId: 'BANK',
      codes,
      accounts,
      booking: { type: 'match', allocations: [{ key: 'a', accountId: 'DEB', amountCents: 12100 }, { key: 'c', accountId: 'DEB', amountCents: -2100 }] },
    });
    expect(rows(e)).toEqual([['BANK', 10000, null, null, null], ['DEB', -12100, null, null, 'a'], ['DEB', 2100, null, null, 'c']]);
  });

  it('direct with I21: 121 gross paid. D Expense 100; D VAT receivable 21 (5b); C Bank 121', () => {
    const e = buildBankBookingEntry({ amountCents: -12100, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'KOST', vatCode: 'I21' } });
    expect(rows(e)).toEqual([['BANK', -12100, null, null, null], ['KOST', 10000, null, null, null], ['BTW_TV', 2100, '5b', 'vat', null]]);
  });

  it('direct with IGEEN: the gross amount on the expense account', () => {
    const e = buildBankBookingEntry({ amountCents: -1195, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'BANKKOSTEN', vatCode: 'IGEEN' } });
    expect(rows(e)).toEqual([['BANK', -1195, null, null, null], ['BANKKOSTEN', 1195, null, null, null]]);
  });

  it('direct with IBEUD (service from outside the EU): base 100, VAT 21 self-assessed in 4a and 5b', () => {
    const e = buildBankBookingEntry({ amountCents: -10000, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'SOFTWARE', vatCode: 'IBEUD' } });
    expect(rows(e)).toEqual([
      ['BANK', -10000, null, null, null],
      ['SOFTWARE', 10000, '4a', 'base', null],
      ['BTW_TV', 2100, '5b', 'vat', null],
      ['BTW_TB', -2100, '4a', 'vat', null],
    ]);
  });

  it.each([
    ['IVERL (domestic reverse charge)', 'IVERL', -10000, [['K', 10000, '2a', 'base'], ['BTW_TV', 2100, '5b', 'vat'], ['BTW_TB', -2100, '2a', 'vat']]],
    ['IEUD (EU service)', 'IEUD', -10000, [['K', 10000, '4b', 'base'], ['BTW_TV', 2100, '5b', 'vat'], ['BTW_TB', -2100, '4b', 'vat']]],
    ['IEUG (EU goods)', 'IEUG', -10000, [['K', 10000, '4b', 'base'], ['BTW_TV', 2100, '5b', 'vat'], ['BTW_TB', -2100, '4b', 'vat']]],
    ['I9', 'I9', -10900, [['K', 10000, null, null], ['BTW_TV', 900, '5b', 'vat']]],
    ['V9', 'V9', 10900, [['K', -10000, '1b', 'base'], ['BTW_TB', -900, '1b', 'vat']]],
    ['V0', 'V0', 10000, [['K', -10000, '1e', 'base']]],
    ['VVERL', 'VVERL', 10000, [['K', -10000, '1e', 'base']]],
    ['VEUD (EU service, 3b)', 'VEUD', 10000, [['K', -10000, '3b', 'base']]],
    ['VVRIJ (exempt: no rubric)', 'VVRIJ', 10000, [['K', -10000, null, null]]],
  ] as const)('direct with %s: lines and rubrics', (_n, vatCode, amount, expected) => {
    const e = buildBankBookingEntry({ amountCents: amount, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'K', vatCode } });
    expect(rows(e)).toEqual([['BANK', amount, null, null, null], ...expected.map(([a, v, r, c]) => [a, v, r, c, null])]);
  });

  it('direct with V21: 121 received. D Bank; C Revenue 100 (1a); C VAT payable 21 (1a)', () => {
    const e = buildBankBookingEntry({ amountCents: 12100, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'OMZET', vatCode: 'V21' } });
    expect(rows(e)).toEqual([['BANK', 12100, null, null, null], ['OMZET', -10000, '1a', 'base', null], ['BTW_TB', -2100, '1a', 'vat', null]]);
  });

  it('direct without VAT code on a balance sheet account', () => {
    const e = buildBankBookingEntry({ amountCents: -50000, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'LENING', vatCode: null } });
    expect(rows(e)).toEqual([['BANK', -50000, null, null, null], ['LENING', 50000, null, null, null]]);
  });

  it.each([
    ['private withdrawal', -5000, 'PRIVE_OP'],
    ['private deposit', 5000, 'PRIVE_ST'],
  ])('private: %s', (_n, amount, account) => {
    const e = buildBankBookingEntry({ amountCents: amount, bankAccountId: 'BANK', codes, accounts, booking: { type: 'private' } });
    expect(rows(e)).toEqual([['BANK', amount, null, null, null], [account, -amount, null, null, null]]);
  });

  it.each([-25000, 25000])('transfer between own accounts goes through Kruisposten (%i)', (amount) => {
    const e = buildBankBookingEntry({ amountCents: amount, bankAccountId: 'BANK', codes, accounts, booking: { type: 'transfer' } });
    expect(rows(e)).toEqual([['BANK', amount, null, null, null], ['KRUIS', -amount, null, null, null]]);
  });

  it.each([-31200, 4000])('VAT payment or refund on Btw-afdracht (%i), without a rubric', (amount) => {
    const e = buildBankBookingEntry({ amountCents: amount, bankAccountId: 'BANK', codes, accounts, booking: { type: 'vat_payment' } });
    expect(rows(e)).toEqual([['BANK', amount, null, null, null], ['BTW_AFDR', -amount, null, null, null]]);
  });

  it('every entry is balanced, for amounts on the rounding edge', () => {
    for (const amount of [-1, -5, -12101, 7, 99999]) {
      for (const vatCode of ['I21', 'I9', 'IGEEN', 'IEUD', 'IBEUD']) {
        if (amount > 0) continue;
        expect(isBalanced(buildBankBookingEntry({ amountCents: amount, bankAccountId: 'B', codes, accounts, booking: { type: 'direct', accountId: 'K', vatCode } }))).toBe(true);
      }
      for (const vatCode of ['V21', 'V9', 'V0']) {
        if (amount < 0) continue;
        expect(isBalanced(buildBankBookingEntry({ amountCents: amount, bankAccountId: 'B', codes, accounts, booking: { type: 'direct', accountId: 'K', vatCode } }))).toBe(true);
      }
    }
  });

  it('a refund booked with the purchase code is the mirror image of the payment', () => {
    const paid = buildBankBookingEntry({ amountCents: -12100, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'KOST', vatCode: 'I21' } });
    const refund = buildBankBookingEntry({ amountCents: 12100, bankAccountId: 'BANK', codes, accounts, booking: { type: 'direct', accountId: 'KOST', vatCode: 'I21' } });
    expect(refund).toEqual(paid.map((l) => ({ ...l, amountCents: -l.amountCents })));
  });

  it.each([
    ['an unknown code', -100, 'X99', /Onbekende btw-code/],
    ['a zero amount', 0, 'I21', /0/],
  ])('direct booking refuses %s', (_n, amount, vatCode, message) => {
    expect(() => buildBankBookingEntry({ amountCents: amount, bankAccountId: 'B', codes, accounts, booking: { type: 'direct', accountId: 'K', vatCode } })).toThrow(message);
  });

  it('match lines must add up to the bank amount', () => {
    expect(() =>
      buildBankBookingEntry({ amountCents: 100, bankAccountId: 'B', codes, accounts, booking: { type: 'match', allocations: [{ key: 'a', accountId: 'DEB', amountCents: 90 }] } }),
    ).toThrow(BankBookingError);
  });
});

describe('directCodeRefusal (B245)', () => {
  it('refuses every sales code that asks the VAT id of the customer, and says what to do', () => {
    expect(STANDARD_VAT_CODES.filter((c) => directCodeRefusal(c, 'any')).map((c) => c.code)).toEqual(['VVERL', 'VEUD']);
    const message = directCodeRefusal(codes.get('VEUD')!, 'in')!;
    expect(message).toContain('VEUD');
    expect(message).toContain('btw-id van de klant');
    expect(message).toMatch(/Maak een verkoopfactuur voor deze klant en koppel de transactie daaraan\. /);
  });

  it('names the way for an invoice that was made outside Daelder, with the date that the VAT code follows', () => {
    const way = (date: string) => `Is de factuur buiten Daelder gemaakt, boek de ontvangst dan op Vraagposten en maak een memoriaalboeking van Vraagposten naar de omzetrekening, met deze btw-code, de klant en ${date}.`;
    for (const money of ['in', 'any'] as const) {
      expect(directCodeRefusal(codes.get('VEUD')!, money)!.endsWith(way('de datum van de levering of dienst'))).toBe(true);
      expect(directCodeRefusal(codes.get('VVERL')!, money)!.endsWith(way('de factuurdatum'))).toBe(true);
    }
  });

  it('money that goes back to the customer needs a credit invoice, and a rule for both names both', () => {
    const out = directCodeRefusal(codes.get('VEUD')!, 'out')!;
    expect(out).toMatch(/btw-id van de klant.*Maak een creditfactuur voor deze klant en koppel de transactie daaraan\.$/);
    expect(out).not.toContain('verkoopfactuur');
    expect(directCodeRefusal(codes.get('VEUD')!, 'any')).toMatch(/Maak een verkoopfactuur voor deze klant, of een creditfactuur als je geld terugbetaalt, en koppel/);
    expect(directCodeRefusal(codes.get('V21')!, 'out')).toBeNull();
  });

  it('also a code of the user, and rubric 3b without the question for a VAT id', () => {
    expect(directCodeRefusal({ ...codes.get('V21')!, code: 'EIGEN', requiresCustomerVatId: true }, 'in')).toContain('EIGEN');
    expect(directCodeRefusal({ ...codes.get('VEUD')!, requiresCustomerVatId: false }, 'in')).not.toBeNull();
  });
});

describe('bankBookingWarnings', () => {
  it('a service with the VAT on the delivery date: says in which quarter the VAT counts now (B245)', () => {
    const message = (vatCode: string) => bankBookingWarnings({ type: 'direct', vatCode, codes })[0]!.message;
    for (const [code, rubrics] of [['IEUD', 'rubriek 4b en 5b'], ['IBEUD', 'rubriek 4a en 5b']] as const) {
      expect(message(code)).toContain(rubrics);
      expect(message(code)).toContain('kwartaal van de betaling');
      expect(message(code)).toMatch(/ander kwartaal geleverd.*Inkoop.*leverdatum/);
      expect(message(code)).toContain('alleen aftrekbaar met een factuur');
    }
    expect(message('IBEUD')).toContain('Is de dienst');
    // Goods from the EU and Dutch reverse charge follow the invoice date.
    for (const code of ['I21', 'IEUG', 'IVERL']) expect(message(code)).not.toContain('kwartaal van de betaling');
    const notDeductible = vatCodeMap([{ ...codes.get('IEUD')!, code: 'EIGEN', deductionRubric: null }]);
    expect(bankBookingWarnings({ type: 'direct', vatCode: 'EIGEN', codes: notDeductible })[0]!.message).not.toContain('5b');
  });

  it('both rates of a pair get the same text, also IBEUD in books from before 0.5.0, which have it on the invoice date (B166, B285)', () => {
    const old = vatCodeMap(STANDARD_VAT_CODES.map((c) => (c.code === 'IBEUD' ? { ...c, periodBasis: 'invoice_date' as const } : c)));
    for (const map of [codes, old]) {
      const of = (vatCode: string) => bankBookingWarnings({ type: 'direct', vatCode, codes: map });
      for (const code of ['IVERL', 'IEUD', 'IEUG', 'IBEUD', 'IINV']) expect([code, of(code)]).toEqual([code, of(`${code}9`)]);
      expect(of('IBEUD')[0]!.message).toContain('Is de dienst in een ander kwartaal geleverd');
    }
  });

  it('import with a permit under article 23: the VAT belongs to the quarter of the day of import (B286)', () => {
    const own = vatCodeMap(STANDARD_VAT_CODES);
    for (const vatCode of ['IINV', 'IINV9']) {
      const direct = bankBookingWarnings({ type: 'direct', vatCode, codes: own });
      expect(direct).toEqual([{ code: 'vat_without_document', message: expect.stringMatching(/rubriek 4a en 5b.*kwartaal van de betaling.*dag van invoer.*invoerdocument.*ander kwartaal.*Inkoop.*leverdatum/) }]);
      expect(direct[0]!.message).not.toMatch(/dienst|geleverd/);
      expect(bankBookingWarnings({ type: 'split', vatCodes: [vatCode, null], codes: own })).toEqual(direct);
    }
    expect(bankBookingWarnings({ type: 'split', vatCodes: ['IINV', 'IBEUD'], codes: own })).toHaveLength(2);
  });

  it.each([
    ['I21 without a document', 'I21', ['vat_without_document']],
    ['IBEUD without a document', 'IBEUD', ['vat_without_document']],
    ['V21 without an invoice', 'V21', ['revenue_without_invoice']],
    ['IGEEN: no warning', 'IGEEN', []],
    ['no VAT code: no warning', null, []],
  ] as const)('%s', (_n, vatCode, expected) => {
    expect(bankBookingWarnings({ type: 'direct', vatCode, codes }).map((w) => w.code)).toEqual(expected);
  });

  it.each([
    ['sales invoice paid less, written off', { differenceCents: -100, purchase: false }, ['sales_underpaid']],
    ['sales invoice paid more', { differenceCents: 100, purchase: false, received: true }, ['sales_overpaid']],
    ['sales credit note paid back less', { differenceCents: 100, purchase: false, received: false }, []],
    ['a difference without a cent of VAT in it', { differenceCents: -2, purchase: false }, []],
    ['one cent more', { differenceCents: -3, purchase: false }, ['sales_underpaid']],
    ['purchase paid less, written off', { differenceCents: 100, purchase: true }, ['purchase_underpaid']],
    ['purchase paid more (fx)', { differenceCents: -250, purchase: true }, []],
  ] as const)('payment difference: %s', (_n, writtenOff, expected) => {
    expect(bankBookingWarnings({ type: 'match', vatCode: null, codes, writtenOff }).map((w) => w.code)).toEqual(expected);
  });

  it('says when the VAT of a payment difference changes (B158)', () => {
    const message = (writtenOff: { differenceCents: number; purchase: boolean; received?: boolean }) => bankBookingWarnings({ type: 'match', vatCode: null, codes, writtenOff })[0]!.message;
    expect(message({ differenceCents: 100, purchase: true })).toContain('uiterlijk een jaar nadat je had moeten betalen');
    expect(message({ differenceCents: 100, purchase: true })).toContain('korting voor snel betalen');
    expect(message({ differenceCents: 100, purchase: false, received: true })).toContain('ook btw verschuldigd');
  });

  it('match, private, transfer and VAT payment give no warning', () => {
    for (const type of ['match', 'private', 'transfer', 'vat_payment'] as const) expect(bankBookingWarnings({ type, vatCode: null, codes })).toEqual([]);
  });
});

describe('a payment before the invoice (B284)', () => {
  const quarterly = { vatPeriod: 'quarter', vatExemptFrom: null } as const;
  const warn = (bookingDate: string, vatDate: string, setting: VatSetting = quarterly) => earlyPaymentWarnings(bookingDate, [{ number: '2026-0007', vatDate }], setting);

  it('in an earlier quarter than the VAT: says when the VAT on a prepayment is due', () => {
    expect(warn('2026-03-28', '2026-04-02')).toEqual([
      {
        code: 'payment_before_invoice',
        message:
          'Deze betaling is van 28-03-2026, in het eerste kwartaal van 2026. De btw van factuur 2026-0007 staat in het tweede kwartaal van 2026. ' +
          'Was het een vooruitbetaling, dan ben je de btw verschuldigd zodra je haar ontvangt (Wet OB artikel 13 lid 2), dus in het eerste kwartaal van 2026. ' +
          'Daelder kijkt voor de btw niet naar de dag van betalen. Kijk in welke aangifte deze btw hoort.',
      },
    ]);
    expect(warn('2025-12-30', '2026-01-02')).toHaveLength(1);
  });

  it.each([
    ['in the same quarter, before the invoice', '2026-04-01', '2026-06-30', quarterly],
    ['in a later quarter', '2026-07-01', '2026-06-30', quarterly],
    ['without VAT returns', '2026-03-28', '2026-04-02', { vatPeriod: 'none', vatExemptFrom: null }],
    ['with the VAT after the last return (B270)', '2026-03-28', '2026-04-02', { vatPeriod: 'quarter', vatExemptFrom: '2026-04-01' }],
  ] as [string, string, string, VatSetting][])('no warning %s', (_, bookingDate, vatDate, setting) => expect(warn(bookingDate, vatDate, setting)).toEqual([]));

  it('one for each invoice that it goes for', () => {
    const numbers = earlyPaymentWarnings('2026-03-28', [{ number: 'A', vatDate: '2026-04-02' }, { number: 'B', vatDate: '2026-03-01' }, { number: 'C', vatDate: '2026-07-02' }], quarterly).map((w) => /factuur (\w) /.exec(w.message)![1]);
    expect(numbers).toEqual(['A', 'C']);
  });
});

describe('creditWarnings (B284)', () => {
  const warn = (over: Partial<Parameters<typeof creditWarnings>[0]> = {}) => creditWarnings({ creditCents: 900, purchase: false, withVat: true, ...over });
  it('a credit of the customer: no VAT on it, back or settled after a mistake, and an invoice for a prepayment', () => {
    const [w] = warn();
    expect(w!.code).toBe('sales_credit');
    expect(w!.message).toContain('Over dat tegoed is geen btw geboekt.');
    expect(w!.message).toMatch(/per ongeluk te veel betaald.*betaal het dan terug of verreken het met een volgende factuur/);
    expect(w!.message).toMatch(/vooruitbetaling voor een latere levering of dienst.*btw verschuldigd zodra je het ontvangt.*maak er dan een factuur voor/);
    expect(warn({ withVat: false })[0]!.message).not.toContain('btw');
  });
  it('our credit at the supplier: back or settled, without a word about VAT', () => {
    const [w] = warn({ creditCents: -900, purchase: true });
    expect(w!.code).toBe('purchase_credit');
    expect(w!.message).toMatch(/tegoed bij de leverancier.*terugbetalen of verreken het/);
    expect(w!.message).not.toContain('btw');
  });
  it('nothing about a cent or two, or about a credit note that was paid back too much', () => {
    expect([...warn({ creditCents: 2 }), ...warn({ creditCents: -900 }), ...warn({ creditCents: 900, purchase: true })]).toEqual([]);
  });
});
