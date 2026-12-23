import { describe, expect, it } from 'vitest';
import balans from '../../tests/fixtures/verwacht/balans.json';
import btwOverzicht from '../../tests/fixtures/verwacht/btw-overzicht.json';
import winstEnVerlies from '../../tests/fixtures/verwacht/winst-en-verlies.json';
import { isBalanced } from './journal';
import { STANDARD_CHART } from './seed-data';
import { buildTestAdministrationEntries } from './test-administration';
import { sumByRubric } from './vat-report';

const entries = buildTestAdministrationEntries((code) => code);
const allLines = entries.flatMap((e) => e.lines);

describe('sumByRubric', () => {
  it.each([
    ['sales base and VAT are reported positive', [{ amountCents: -10000, vatRubric: '1a', vatComponent: 'base' }, { amountCents: -2100, vatRubric: '1a', vatComponent: 'vat' }], '1a', 10000, 2100],
    ['a credit note reduces the same rubric (O4)', [{ amountCents: 10000, vatRubric: '1a', vatComponent: 'base' }, { amountCents: 2100, vatRubric: '1a', vatComponent: 'vat' }], '1a', -10000, -2100],
    ['reverse charge: base debit, VAT credit, both positive', [{ amountCents: 8000, vatRubric: '4b', vatComponent: 'base' }, { amountCents: -1680, vatRubric: '4b', vatComponent: 'vat' }], '4b', 8000, 1680],
    ['input VAT 5b is a debit', [{ amountCents: 1680, vatRubric: '5b', vatComponent: 'vat' }], '5b', 0, 1680],
    ['3b only has a base', [{ amountCents: -40000, vatRubric: '3b', vatComponent: 'base' }], '3b', 40000, 0],
  ] as const)('%s', (_n, lines, rubric, base, vat) => {
    const r = sumByRubric(lines);
    expect(r.rubrics[rubric]).toEqual({ baseCents: base, vatCents: vat });
  });

  it('ignores lines without rubric', () => {
    expect(sumByRubric([{ amountCents: 5, vatRubric: null, vatComponent: null }]).totalCents).toBe(0);
  });
});

describe('fixed test administration (hand-calculated in tests/fixtures/verwacht)', () => {
  it('books every standard VAT code at least once and contains a credit note', () => {
    const used = new Set(entries.flatMap((e) => e.document.lines.map((l) => l.vatCode)));
    expect(used.size).toBe(14);
    expect(entries.some((e) => e.document.documentKind === 'credit_note')).toBe(true);
  });

  it('every entry balances', () => {
    for (const e of entries) expect(isBalanced(e.lines)).toBe(true);
  });

  it('VAT return equals btw-overzicht.json', () => {
    const { _toelichting, ...expected } = btwOverzicht;
    void _toelichting;
    expect(sumByRubric(allLines)).toEqual(expected);
  });

  it('profit and loss and balance sheet equal the hand-calculated values', () => {
    const balances = new Map<string, number>();
    for (const l of allLines) balances.set(l.accountId, (balances.get(l.accountId) ?? 0) + l.amountCents);
    const type = (code: string) => STANDARD_CHART.find((a) => a.code === code)?.type;
    const revenue: Record<string, number> = {};
    const expenses: Record<string, number> = {};
    let assets = 0;
    let liabilities = 0;
    for (const [code, bal] of balances) {
      if (bal === 0) continue;
      const t = type(code);
      if (t === 'revenue') revenue[code] = -bal;
      else if (t === 'expense') expenses[code] = bal;
      else if (t === 'asset') assets += bal;
      else liabilities -= bal;
    }
    const revenueTotal = Object.values(revenue).reduce((a, b) => a + b, 0);
    const expenseTotal = Object.values(expenses).reduce((a, b) => a + b, 0);
    expect({ revenue, expenses, revenueTotalCents: revenueTotal, expenseTotalCents: expenseTotal, resultCents: revenueTotal - expenseTotal }).toEqual({
      revenue: winstEnVerlies.revenue,
      expenses: winstEnVerlies.expenses,
      revenueTotalCents: winstEnVerlies.revenueTotalCents,
      expenseTotalCents: winstEnVerlies.expenseTotalCents,
      resultCents: winstEnVerlies.resultCents,
    });
    for (const [code, bal] of Object.entries(balans.balances)) expect(balances.get(code)).toBe(bal);
    expect(assets).toBe(balans.assetsCents);
    expect(liabilities).toBe(balans.liabilitiesCents);
    expect(assets - liabilities).toBe(balans.resultCents);
  });
});
