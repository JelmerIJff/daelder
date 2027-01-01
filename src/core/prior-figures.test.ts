import { describe, expect, it } from 'vitest';
import { type PriorRubrics, otherPriorFiguresText, priorLeftOutText, priorProposal, priorRubricsSchema, priorTotals, priorVatWarning, samePriorRubrics } from './prior-figures';
import { RUBRICS, type Rubric } from './vat';
import { type VatClosingLineInput } from './vat-closing';

const figures = (f: Partial<Record<Rubric, [base: number, vat: number]>> = {}) =>
  Object.fromEntries(RUBRICS.map((r) => [r, { baseCents: f[r]?.[0] ?? 0, vatCents: f[r]?.[1] ?? 0 }])) as PriorRubrics;

describe('the figures of the previous package (B268)', () => {
  it('come to 5a, 5b and the total, also when they are negative', () => {
    expect(priorTotals(figures({ '1a': [10001, 2101], '1b': [-500, -45], '3b': [30000, 0], '4b': [1000, 210], '5b': [0, 333] }))).toMatchObject({ due5aCents: 2266, input5bCents: 333, totalCents: 1933 });
    expect(priorTotals(figures())).toMatchObject({ due5aCents: 0, input5bCents: 0, totalCents: 0 });
  });

  it.each<[string, unknown]>([
    ['a base in 5b', figures({ '5b': [100, 21] })],
    ...(['1e', '3a', '3b', '3c'] as const).map((r): [string, unknown] => [`VAT in ${r}`, figures({ [r]: [100, 21] })]),
    ['a fraction of a cent', figures({ '1a': [100.5, 21] })],
    ['a text', { ...figures(), '1a': { baseCents: '100', vatCents: 0 } }],
    ['a rubric that is not there', { '1a': { baseCents: 100, vatCents: 21 } }],
    ['an unknown rubric', { ...figures(), '9z': { baseCents: 0, vatCents: 0 } }],
  ])('refuses %s', (_, value) => {
    expect(priorRubricsSchema.safeParse(value).success).toBe(false);
    expect(() => priorTotals(value as PriorRubrics)).toThrow();
  });

  it('are proposed from the imported lines with a rubric; lines without one only count on the VAT accounts', () => {
    const line = (amountCents: number, vatRubric: Rubric | null, vatComponent: 'base' | 'vat' | null, account: VatClosingLineInput['account']): VatClosingLineInput => ({ amountCents, vatRubric, vatComponent, account });
    const p = priorProposal([line(-10000, '1a', 'base', 'other'), line(-2100, '1a', 'vat', 'vat_payable'), line(333, '5b', 'vat', 'vat_receivable'), line(5000, null, null, 'vat_payable'), line(-7, null, null, 'vat_receivable')]);
    expect(p).toEqual({ rubrics: figures({ '1a': [10000, 2100], '5b': [0, 333] }), onAccounts: { dueCents: -2900, deductibleCents: 326 } });
    expect(priorProposal([])).toEqual({ rubrics: figures(), onAccounts: { dueCents: 0, deductibleCents: 0 } });
    expect(samePriorRubrics(p.rubrics, figures({ '1a': [10000, 2100], '5b': [0, 333] }))).toBe(true);
    expect(samePriorRubrics(p.rubrics, figures({ '1a': [10001, 2100], '5b': [0, 333] }))).toBe(false);
  });
});

describe('what is said about them', () => {
  const part = { from: '2025-10-01', through: '2025-11-30', rubrics: figures({ '1a': [20000, 4200] }) };

  it('warns when their VAT is not what the auditfile has on the VAT accounts, per account', () => {
    expect(priorVatWarning({ due5aCents: 4200, input5bCents: 100 }, { dueCents: 4200, deductibleCents: 100 })).toBeNull();
    expect(priorVatWarning({ due5aCents: 4200, input5bCents: 100 }, { dueCents: 4300, deductibleCents: 200 })).toBe(
      'In de cijfers van je vorige pakket staat EUR 42,00 verschuldigde btw en EUR 1,00 voorbelasting. Volgens de auditfile is in die dagen EUR 43,00 op Te betalen btw geboekt en EUR 2,00 op Te vorderen btw. Dat kan kloppen, bijvoorbeeld als daar ook een betaling van een eerdere aangifte op staat. Kijk het na in je vorige pakket. Blijft er na het afsluiten een saldo op die rekeningen staan, dan staat dat bij het kwartaal.',
    );
  });

  it('names the return with other figures than the auditfile, and a report over a part of the days', () => {
    expect(otherPriorFiguresText(part, 0, -100)).toBe('In de aangifte over kwartaal 4 van 2025 staan voor de dagen tot en met 30-11-2025 andere cijfers dan in de auditfile: EUR 42,00 te betalen in plaats van per saldo geen btw. De hele aangifte komt daarmee exact op EUR 1,00 terug.');
    expect(priorLeftOutText(part)).toBe('In de aangifte over kwartaal 4 van 2025 zitten ook de cijfers uit je vorige pakket tot en met 30-11-2025. Dit overzicht heeft maar een deel van die dagen, dus die cijfers tellen hier niet mee in wat je in Daelder aangeeft. Kies het hele kwartaal om ze te zien.');
  });
});
