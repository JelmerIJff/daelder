import { describe, expect, it } from 'vitest';
import { reverseLines } from './journal';
import { quarterRange } from './vat-closing';
import {
  correctableThrough,
  correctionQuarter,
  afterTermText,
  choiceNotices,
  correctionTerm,
  correctionVatDate,
  correctionVerdict,
  icpCorrections,
  icpReturn,
  interestFreeThrough,
  isCorrectable,
  joiningQuarter,
  openCorrectionsText,
  rubric3bOfQuarter,
  rubricEffectText,
  supplementDueDate,
  termPassedText,
  vatCalendar,
} from './vat-correction';
import { type RubricLine } from './vat-report';

/** Lines as the journal holds them: positive is debit. */
const sale = (vat: number, base = 0): RubricLine[] => [
  { amountCents: -base, vatRubric: '1a', vatComponent: 'base' },
  { amountCents: -vat, vatRubric: '1a', vatComponent: 'vat' },
];
const purchase = (vat: number): RubricLine[] => [{ amountCents: vat, vatRubric: '5b', vatComponent: 'vat' }];
const euService = (base: number): RubricLine[] => [{ amountCents: -base, vatRubric: '3b', vatComponent: 'base' }];
const reverseCharge = (base: number, vat: number): RubricLine[] => [
  { amountCents: base, vatRubric: '4b', vatComponent: 'base' },
  { amountCents: -vat, vatRubric: '4b', vatComponent: 'vat' },
  { amountCents: vat, vatRubric: '5b', vatComponent: 'vat' },
];

describe('correctionVatDate (B250: always in the first quarter without a return)', () => {
  it.each([
    ['2026-02-12', '2026-07-01', 'earlier: the first day'],
    ['2026-06-30', '2026-07-01', 'the day before: the first day'],
    ['2026-07-01', '2026-07-01', 'the first day itself'],
    ['2026-08-15', '2026-08-15', 'in the quarter: the booking date'],
    ['2026-09-30', '2026-09-30', 'the last day itself'],
    ['2026-10-01', '2026-09-30', 'later: the last day'],
  ])('%s -> %s (%s)', (bookingDate, expected) => {
    expect(correctionVatDate(bookingDate, quarterRange(2026, 3))).toBe(expected);
  });
});

describe('time limits (B250, B252)', () => {
  it('a quarter can be corrected through the fifth year after its own year', () => {
    expect(correctableThrough('2024-03-31')).toBe('2029-12-31');
    expect(correctableThrough('2024-12-31')).toBe('2029-12-31');
    expect(isCorrectable('2024-03-31', '2029-12-31')).toBe(true);
    expect(isCorrectable('2024-03-31', '2030-01-01')).toBe(false);
  });

  it('a supplement is due eight weeks after the first open correction was booked', () => {
    expect(supplementDueDate('2027-01-15')).toBe('2027-03-12');
    expect(supplementDueDate('2026-12-31')).toBe('2027-02-25');
    expect(supplementDueDate('2028-01-31')).toBe('2028-03-27');
  });

  it('no interest through 31 March of the year after', () => {
    expect(interestFreeThrough('2026-03-31')).toBe('2027-03-31');
    expect(interestFreeThrough('2026-12-31')).toBe('2027-03-31');
  });
});

describe('correctionVerdict (B251: EUR 1,000 per corrected quarter, net)', () => {
  it.each([
    { name: 'EUR 999.99 to pay', lines: sale(99999, 476186), net: 99999, verdict: 'may_join' },
    { name: 'EUR 1,000.00 to pay', lines: sale(100000, 476190), net: 100000, verdict: 'may_join' },
    { name: 'EUR 1,000.01 to pay', lines: sale(100001, 476195), net: 100001, verdict: 'supplement' },
    { name: 'EUR 999.99 back', lines: purchase(99999), net: -99999, verdict: 'may_join' },
    { name: 'EUR 1,000.00 back', lines: purchase(100000), net: -100000, verdict: 'may_join' },
    { name: 'EUR 1,000.01 back', lines: purchase(100001), net: -100001, verdict: 'supplement' },
    { name: 'EUR 1,500 more due and EUR 800 more input VAT is EUR 700', lines: [...sale(150000, 714286), ...purchase(80000)], net: 70000, verdict: 'may_join' },
    { name: 'due and input VAT that net to EUR 1,000.00', lines: [...sale(150000, 714286), ...purchase(50000)], net: 100000, verdict: 'may_join' },
    { name: 'due and input VAT that net to EUR 1,000.01', lines: [...sale(150000, 714286), ...purchase(49999)], net: 100001, verdict: 'supplement' },
    { name: 'due and input VAT that net to EUR 1,000.01 back', lines: [...sale(50000, 238095), ...purchase(150001)], net: -100001, verdict: 'supplement' },
    { name: 'two corrections of EUR 900 count together', lines: [...sale(90000, 428571), ...sale(90000, 428571)], net: 180000, verdict: 'supplement' },
    { name: 'a large one brought under the limit by a later one', lines: [...sale(180000, 857143), ...sale(-90000, -428571)], net: 90000, verdict: 'may_join' },
    { name: 'a reverse-charge purchase nets to zero but has amounts', lines: reverseCharge(1000000, 210000), net: 0, verdict: 'may_join' },
    { name: 'a base without VAT has an amount', lines: [{ amountCents: -5000, vatRubric: '1e', vatComponent: 'base' }], net: 0, verdict: 'may_join' },
    { name: 'only 3b', lines: euService(500000), net: 0, verdict: 'nothing_to_declare' },
    { name: '3b next to VAT', lines: [...euService(500000), ...purchase(8400)], net: -8400, verdict: 'may_join' },
    { name: 'a correction with its reversal', lines: [...sale(210000, 1000000), ...sale(-210000, -1000000)], net: 0, verdict: 'nothing_to_declare' },
    { name: 'no lines', lines: [], net: 0, verdict: 'nothing_to_declare' },
  ] as { name: string; lines: RubricLine[]; net: number; verdict: string }[])('$name: $verdict', ({ lines, net, verdict }) => {
    expect(correctionVerdict(lines)).toEqual({ netVatCents: net, verdict });
  });

  it('takes a supplement for any amount when no return follows (B270)', () => {
    const verdict = (lines: RubricLine[]) => correctionVerdict(lines, { returnFollows: false }).verdict;
    expect(verdict(purchase(8400))).toBe('supplement');
    expect(verdict(sale(100001, 476195))).toBe('supplement');
    expect(verdict(reverseCharge(1000000, 210000))).toBe('supplement');
    expect(verdict(euService(500000))).toBe('nothing_to_declare');
    expect(verdict([...purchase(8400), ...purchase(-8400)])).toBe('nothing_to_declare');
  });

  it('a reversal made from the journal lines cancels the correction', () => {
    const lines = [
      { accountId: 'other', amountCents: 40000 },
      { accountId: 'R1400', amountCents: 8400, vatCode: 'I21', vatRubric: '5b', vatComponent: 'vat' },
      { accountId: 'bank', amountCents: -48400 },
    ] as const;
    expect(correctionVerdict(lines)).toEqual({ netVatCents: -8400, verdict: 'may_join' });
    expect(correctionVerdict([...lines, ...reverseLines(lines)])).toEqual({ netVatCents: 0, verdict: 'nothing_to_declare' });
  });
});

describe('rubric3bOfQuarter (B253: the amount for the letter)', () => {
  it('is the filed base plus every 3b correction; other rubrics do not count', () => {
    expect(rubric3bOfQuarter(500000, [])).toBe(500000);
    expect(rubric3bOfQuarter(500000, [...euService(120050), ...euService(-20000), ...sale(2100, 10000)])).toBe(600050);
    expect(rubric3bOfQuarter(0, euService(-40000))).toBe(-40000);
  });
});

describe('icpCorrections (B253: rubric 2a of the ICP return)', () => {
  const customer = (vatId: string | null, name: string, contactId: string, countryCode = 'DE') => ({ vatId, name, contactId, countryCode });
  const l3b = (reported: number, periodStart: string, c: ReturnType<typeof customer> | null) => ({ amountCents: -reported, vatRubric: '3b', vatComponent: 'base', customer: c, periodStart }) as const;
  const de = customer('DE 123.456.789', 'Kunde GmbH', 'c1');
  const be = customer('BE0123456789', 'Klant BVBA', 'c2', 'BE');

  it('per corrected quarter and VAT id, with the sign, oldest quarter first', () => {
    const rows = icpCorrections([
      l3b(30000, '2026-04-01', de),
      l3b(-20000, '2026-01-01', de),
      l3b(50000, '2026-01-01', be),
      l3b(-5000, '2026-01-01', customer('DE123456789', 'Kunde GmbH', 'c1')),
    ]);
    expect(rows).toEqual([
      { year: 2026, quarter: 1, periodStart: '2026-01-01', vatId: 'BE0123456789', countryCode: 'BE', name: 'Klant BVBA', contactId: 'c2', servicesCents: 50000 },
      { year: 2026, quarter: 1, periodStart: '2026-01-01', vatId: 'DE123456789', countryCode: 'DE', name: 'Kunde GmbH', contactId: 'c1', servicesCents: -25000 },
      { year: 2026, quarter: 2, periodStart: '2026-04-01', vatId: 'DE123456789', countryCode: 'DE', name: 'Kunde GmbH', contactId: 'c1', servicesCents: 30000 },
    ]);
  });

  it('a wrong VAT id gives a minus for the one and a plus for the other', () => {
    expect(icpCorrections([l3b(-10000, '2026-01-01', de), l3b(10000, '2026-01-01', be)]).map((r) => [r.vatId, r.servicesCents])).toEqual([
      ['BE0123456789', 10000],
      ['DE123456789', -10000],
    ]);
  });

  it('a correction with its reversal gives no line', () => {
    expect(icpCorrections([l3b(10000, '2026-01-01', de), l3b(-10000, '2026-01-01', de)])).toEqual([]);
  });

  it('the same customer in two quarters is not netted', () => {
    expect(icpCorrections([l3b(10000, '2026-01-01', de), l3b(-10000, '2026-04-01', de)]).map((r) => r.servicesCents)).toEqual([10000, -10000]);
  });

  it('a customer without a VAT id stays visible, and other rubrics are left out', () => {
    const rows = icpCorrections([l3b(10000, '2026-01-01', null), { amountCents: -2100, vatRubric: '1a', vatComponent: 'vat', customer: de, periodStart: '2026-01-01' }]);
    expect(rows).toEqual([{ year: 2026, quarter: 1, periodStart: '2026-01-01', vatId: null, countryCode: null, name: null, contactId: null, servicesCents: 10000 }]);
  });
});

describe('icpReturn (B253: the list of a period with the lines for rubric 2a)', () => {
  const customer = { vatId: 'DE123456789', name: 'Kunde GmbH', contactId: 'c1', countryCode: 'DE' };
  const l3b = (reported: number, vatDate: string, periodStart: string | null, countsFrom = vatDate) =>
    ({ amountCents: -reported, vatDate, vatRubric: '3b', vatComponent: 'base', customer, corrects: periodStart === null ? null : { periodStart, countsFrom } }) as const;
  const lines = [l3b(40000, '2026-07-10', null), l3b(-15000, '2026-08-01', '2026-01-01'), l3b(5000, '2026-09-30', '2026-04-01'), l3b(7000, '2026-10-01', '2026-01-01')];
  const list = (from: string, to: string) => {
    const r = icpReturn(lines, { from, to });
    return [r.items.map((i) => i.servicesCents), r.totalCents, r.corrections.map((c) => [c.quarter, c.vatId, c.servicesCents])];
  };

  it('has the corrections of the period apart, not in the total', () => {
    expect(list('2026-07-01', '2026-09-30')).toEqual([[40000], 40000, [[1, 'DE123456789', -15000], [2, 'DE123456789', 5000]]]);
    expect(list('2026-10-01', '2026-12-31')).toEqual([[], 0, [[1, 'DE123456789', 7000]]]);
    expect(list('2026-01-01', '2026-03-31')).toEqual([[], 0, []]);
  });

  it('a reversal is on the list of the correction it reverses, also when its own VAT date lies in an earlier quarter', () => {
    const pair = [l3b(1250000, '2026-08-10', '2026-01-01'), l3b(-1250000, '2026-06-30', '2026-01-01', '2026-08-10'), l3b(5000, '2026-06-30', '2026-01-01', '2026-08-10')];
    const of = (from: string, to: string) => icpReturn(pair, { from, to }).corrections.map((c) => [c.quarter, c.servicesCents]);
    expect([of('2026-04-01', '2026-06-30'), of('2026-07-01', '2026-09-30')]).toEqual([[], [[1, 5000]]]);
  });

  it('a correction is on the list of the day it counts from, and never on that of the quarter it corrects', () => {
    const only = (vatDate: string) => (from: string, to: string) => icpReturn([l3b(12500, vatDate, '2026-04-01')], { from, to }).corrections.map((c) => [c.quarter, c.servicesCents]);
    for (const vatDate of ['2026-07-01', '2026-08-01', '2026-09-30']) {
      expect([only(vatDate)('2026-04-01', '2026-06-30'), only(vatDate)('2026-07-01', '2026-09-30'), only(vatDate)('2026-10-01', '2026-12-31')], vatDate).toEqual([[], [[2, 12500]], []]);
    }
  });
});

describe('correctionQuarter (B250, B270): where a correction gets its VAT date', () => {
  it.each([
    ['the quarter after the last return', '2026-06-30', null, null, '2026-07-01'],
    ['also when its year is closed, as long as returns follow', '2026-06-30', null, '2026-12-31', '2026-07-01'],
    ['the first quarter without a return any more', '2026-09-30', '2026-10-01', null, '2026-10-01'],
    ['also after an earlier year was closed', '2026-09-30', '2026-10-01', '2025-12-31', '2026-10-01'],
    ['the first after a closed year that holds that quarter', '2026-09-30', '2026-10-01', '2026-12-31', '2027-01-01'],
    ['a quarter that still takes a return', '2026-06-30', '2026-10-01', null, '2026-07-01'],
  ] as const)('%s', (_n, lastReturnEnd, vatExemptFrom, yearsClosedThrough, start) => {
    expect(correctionQuarter({ lastReturnEnd, vatExemptFrom, yearsClosedThrough }).start).toBe(start);
  });
});

describe('joiningQuarter (B251)', () => {
  it.each([
    ['in the first quarter without a return', '2026-04-01', '2026-05-10', 2],
    ['before it: left open at an earlier closing', '2026-07-01', '2026-05-10', 3],
    ['after it: an earlier quarter was reopened', '2026-04-01', '2026-08-10', 3],
    ['in the next year', '2026-10-01', '2027-01-01', 1],
  ] as const)('the last VAT date lies %s', (_n, start, countsFrom, quarter) => {
    expect(joiningQuarter({ start }, countsFrom)).toMatchObject({ quarter, year: countsFrom === '2027-01-01' ? 2027 : 2026 });
  });
});

describe('rubricEffectText', () => {
  it('names a base as turnover or as what was bought', () => {
    const text = (rubric: '1a' | '2a' | '3b' | '4a' | '4b' | '5b', baseCents: number, vatCents: number) => rubricEffectText({ rubric, baseCents, vatCents });
    expect(text('1a', 40000, 8400)).toBe('1a: omzet EUR 400,00, btw EUR 84,00');
    for (const r of ['2a', '4a', '4b'] as const) expect(text(r, 100000, 21000)).toBe(`${r}: inkoop EUR 1.000,00, btw EUR 210,00`);
    expect(text('5b', 0, 8400)).toBe('5b: btw EUR 84,00');
    expect(text('3b', 12500, 0)).toBe('3b: omzet EUR 125,00');
  });

  it('of a correction that goes along, says that 3b is not in the return but on the ICP list (B253)', () => {
    expect(rubricEffectText({ rubric: '3b', baseCents: 12500, vatCents: 0 }, '2026-08-05')).toBe('3b: omzet EUR 125,00, niet in deze aangifte maar op de ICP-lijst van Q3 2026');
    expect(rubricEffectText({ rubric: '1a', baseCents: 40000, vatCents: 8400 }, '2026-08-05')).toBe('1a: omzet EUR 400,00, btw EUR 84,00');
  });
});

const TERM_PASSED =
  'De Belastingdienst neemt correcties aan tot en met vijf jaar na het jaar van het kwartaal. Voor Q1 2026 was dat 31-12-2031, en die dag is voorbij. ' +
  'De Belastingdienst zegt niet duidelijk of een correctie dan nog mee kan in een aangifte of een suppletie. Vraag dat aan de BelastingTelefoon voordat je iets aangeeft.';
const OTHERWISE = ' Kan het niet meer, dan staat op de pagina Periodes bij elke open correctie wat je dan doet.';

describe('the term of a correction that is not declared yet (B250)', () => {
  it('says nothing up to and including the last day', () => {
    expect(correctionTerm('2026-03-31', '2031-12-31')).toEqual({ correctableThrough: '2031-12-31', termPassed: false, termNotice: null });
  });

  it('after that day says what to ask and what to do otherwise', () => {
    expect(correctionTerm('2026-03-31', '2032-01-01')).toEqual({ correctableThrough: '2031-12-31', termPassed: true, termNotice: TERM_PASSED + OTHERWISE });
    expect(correctionTerm('2026-03-31', '2032-01-01', 'closed_supplement').termNotice).toBe(`${TERM_PASSED} Kan het niet meer, laat de suppletie dan heropenen. Op de pagina Periodes staat daarna bij elke correctie wat je ermee doet.`);
  });

  it('has no notice when there is nothing left to declare', () => {
    expect(correctionTerm('2026-03-31', '2032-01-01', 'nothing')).toEqual({ correctableThrough: '2031-12-31', termPassed: true, termNotice: null });
  });
});

describe('what can be done with an open correction that cannot be declared any more (O37)', () => {
  it('a memoriaal, and a purchase that is not paid: reverse, and book again without VAT', () => {
    expect(afterTermText({ kind: 'manual' })).toBe("Kan deze btw niet meer worden aangegeven, boek deze memoriaalboeking dan tegen. Boek haar daarna opnieuw zonder btw-code, en kies geen kwartaal bij 'Verbetert de btw-aangifte over'.");
    expect(afterTermText({ kind: 'purchase', paid: false })).toBe('Kan deze btw niet meer worden aangegeven, boek dit stuk dan tegen. Kies in het concept dat daarna klaarstaat de code zonder btw en boek het opnieuw.');
  });

  it('a paid purchase: the payment first', () => {
    expect(afterTermText({ kind: 'purchase', paid: true })).toBe('Kan deze btw niet meer worden aangegeven, draai dan eerst de betaling van dit stuk terug. Boek het stuk daarna tegen, kies in het concept dat klaarstaat de code zonder btw en boek het opnieuw.');
  });

  it('a purchase paid in a closed fiscal year: the payment only after the owner reopened it', () => {
    const text = (closedYears: number[]) => afterTermText({ kind: 'purchase', paid: true, closedYears });
    const start = 'Kan deze btw niet meer worden aangegeven, draai dan eerst de betaling van dit stuk terug. ';
    const end = ' Boek het stuk daarna tegen, kies in het concept dat klaarstaat de code zonder btw en boek het opnieuw.';
    expect(text([2024])).toBe(`${start}De betaling staat in het afgesloten boekjaar 2024; maak haar ongedaan nadat de eigenaar dat jaar heeft heropend.${end}`);
    expect(text([2024, 2025])).toBe(`${start}De betaling staat in het afgesloten boekjaar 2024; maak haar ongedaan nadat de eigenaar de boekjaren 2024 en 2025 heeft heropend, het laatste jaar eerst.${end}`);
    expect(text([])).toBe(afterTermText({ kind: 'purchase', paid: true }));
  });

  it('a sales invoice cannot be reversed, and a credit note does something else (B254)', () => {
    expect(afterTermText({ kind: 'sales' })).toBe('Een verkoopfactuur kun je niet tegenboeken. Een creditfactuur haalt deze btw uit een latere aangifte, terwijl ze nooit is aangegeven. Vraag de BelastingTelefoon wat je moet doen.');
  });

  it('a bank booking: in a closed fiscal year only after the owner reopened it', () => {
    expect(afterTermText({ kind: 'bank', closedYear: null })).toBe('Kan deze btw niet meer worden aangegeven, boek deze bankboeking dan tegen en verwerk de transactie opnieuw zonder btw-code.');
    expect(afterTermText({ kind: 'bank', closedYear: 2025 })).toBe('Kan deze btw niet meer worden aangegeven, dan moet de eigenaar eerst boekjaar 2025 heropenen, en elk later jaar dat ook is afgesloten. Boek deze bankboeking daarna tegen en verwerk de transactie opnieuw zonder btw-code.');
  });

  it('a reversal cannot be reversed itself', () => {
    expect(afterTermText({ kind: 'reversal' })).toBe('Een tegenboeking kun je niet zelf weer tegenboeken. Vraag de BelastingTelefoon wat je moet doen.');
  });
});

describe('what to know before the choice at closing (O34, O36)', () => {
  const q = { year: 2026, quarter: 1 };
  const joined = (joinedEarlierCents: number, netVatCents: number, filedByObjection = false) => choiceNotices({ ...q, joinedEarlierCents, netVatCents, filedByObjection });
  const DOUBT = ' Samen is het meer dan EUR 1.000. De Belastingdienst zegt niet of de grens per correctie of per kwartaal geldt; bij twijfel maak je een suppletie.';

  it('nothing went along and no supplement was filed: nothing to say', () => {
    expect(joined(0, 70000)).toEqual([]);
  });

  it('names what went along before, and the doubt once it is more than EUR 1.000 together', () => {
    expect(joined(60000, 40000)).toEqual(['Op Q1 2026 ging eerder al EUR 600,00 (te betalen) mee.']);
    expect(joined(60000, 40001)).toEqual([`Op Q1 2026 ging eerder al EUR 600,00 (te betalen) mee.${DOUBT}`]);
    expect(joined(-60000, -70000)).toEqual([`Op Q1 2026 ging eerder al EUR 600,00 (terug) mee.${DOUBT}`]);
    // One to pay and one to get back: the balance counts (B251).
    expect(joined(-60000, 70000)).toEqual(['Op Q1 2026 ging eerder al EUR 600,00 (terug) mee.']);
  });

  it('after a supplement that was filed: the objection', () => {
    const filed = 'Over Q1 2026 is al een suppletie ingediend. De Belastingdienst zegt dat je een ingediende suppletie wijzigt met een bezwaar, en ook dat een klein bedrag mee mag in de volgende aangifte.';
    expect(joined(0, 20000, true)).toEqual([filed]);
    expect(joined(60000, 20000, true)).toEqual(['Op Q1 2026 ging eerder al EUR 600,00 (te betalen) mee.', filed]);
  });
});

describe('openCorrectionsText (B256)', () => {
  const group = { year: 2026, quarter: 1, count: 1, netVatCents: -8400, verdict: 'may_join' as const, joinsQuarter: { year: 2026, quarter: 3 }, supplementDueDate: '2026-10-05', correctableThrough: '2031-12-31', termPassed: false, termNotice: null };

  it('small: the choice waits at closing', () => {
    expect(openCorrectionsText(group)).toBe('Op Q1 2026 staat 1 correctie open, per saldo EUR 84,00 terug. Bij het afsluiten van Q3 2026 kies je of die meegaat in die aangifte. Je kunt er ook een suppletie van maken.');
    expect(openCorrectionsText({ ...group, count: 2, netVatCents: 0 })).toMatch(/^Op Q1 2026 staan 2 correcties open, per saldo geen btw\. .*of die meegaan/);
  });

  it('above the limit: a supplement, with its last day', () => {
    expect(openCorrectionsText({ ...group, count: 2, netVatCents: 105000, verdict: 'supplement', joinsQuarter: null })).toBe(
      'Op Q1 2026 staan 2 correcties open, per saldo EUR 1.050,00 te betalen. Dat is meer dan EUR 1.000, dus er is een suppletie nodig: uiterlijk 05-10-2026, of eerder als je de fout eerder zag.',
    );
  });

  it('after the last day it ends with what to ask first', () => {
    const late = openCorrectionsText({ ...group, ...correctionTerm('2026-03-31', '2032-01-01') });
    expect(late).toBe(`${openCorrectionsText(group)} ${TERM_PASSED}${OTHERWISE}`);
  });

  it('no return follows any more: a supplement for a small amount too, without the eight weeks (B270)', () => {
    const small = { ...group, verdict: 'supplement' as const, joinsQuarter: null, supplementDueDate: null };
    expect(openCorrectionsText(small)).toBe('Op Q1 2026 staat 1 correctie open, per saldo EUR 84,00 terug. Je doet geen btw-aangifte meer, dus deze correctie gaat met een suppletie, ook als het om EUR 1.000 of minder gaat.');
    expect(openCorrectionsText({ ...small, count: 2 })).toMatch(/dus deze correcties gaan met een suppletie, ook als het om EUR 1\.000 of minder gaat\.$/);
    expect(openCorrectionsText({ ...small, netVatCents: 0, verdict: 'nothing_to_declare' })).toBe('Op Q1 2026 staat 1 correctie open, maar er verandert geen bedrag in een aangifte. Je hoeft er niets voor aan te geven.');
  });

  it('nothing to declare: processed at the next closing', () => {
    expect(openCorrectionsText({ ...group, netVatCents: 0, verdict: 'nothing_to_declare', supplementDueDate: null })).toBe('Op Q1 2026 staat 1 correctie open, maar er verandert geen bedrag in een aangifte. Ze telt als verwerkt zodra je Q3 2026 afsluit.');
  });
});

describe('a quarter that ended too long ago (B250)', () => {
  it('says so from the first day after the term, and nothing before it', () => {
    const quarter = { year: 2021, quarter: 2 };
    expect(termPassedText(quarter, '2026-12-31')).toBeNull();
    expect(termPassedText(quarter, '2027-01-01')).toBe('De btw van Q2 2021 is niet meer te corrigeren: dat kon tot en met 31-12-2026.');
  });
});

describe('where VAT can still go (B250)', () => {
  const calendar = vatCalendar([
    { from: '', to: '2025-12-31', reason: 'voor de start' },
    { from: '2026-01-01', to: '2026-03-31', reason: 'dicht', isReturn: true },
    { from: '2026-04-01', to: '2026-06-30', reason: 'dicht', isReturn: true },
  ]);

  it('a quarter with a return takes corrections, with a VAT date after the last return', () => {
    expect([calendar.closedOn('2026-02-01'), calendar.correctionOn('2026-02-01', '2026-02-01')]).toEqual(['dicht', '2026-07-01']);
    expect(calendar.correctionOn('2026-03-31', '2026-08-12')).toBe('2026-08-12');
    expect(calendar.correctionOn('2026-04-01', '2026-11-02')).toBe('2026-09-30');
  });

  it('an open quarter and a period closed elsewhere take none', () => {
    expect([calendar.closedOn('2026-07-01'), calendar.correctionOn('2026-07-01', '2026-07-01')]).toEqual([null, null]);
    expect([calendar.closedOn('2025-11-01'), calendar.correctionOn('2025-11-01', '2026-07-01')]).toEqual(['voor de start', null]);
    expect(vatCalendar([]).correctionOn('2026-02-01', '2026-02-01')).toBeNull();
  });

  it('the next return is over the first quarter after everything that is closed, imported or before the start', () => {
    const next = (to: string[], vatExemptFrom: string | null = null) => vatCalendar(to.map((t) => ({ from: '', to: t, reason: 'dicht' })), vatExemptFrom).nextReturn;
    expect(next([])).toBeNull();
    expect(next(['2026-03-31', '2025-12-31'])).toEqual({ year: 2026, quarter: 2 });
    // Halfway a quarter: the rest of it is still declared here.
    expect(next(['2026-02-28'])).toEqual({ year: 2026, quarter: 1 });
    expect(next(['2026-03-31'], '2026-04-01')).toBeNull();
  });

  it('after a year that was closed without returns, a correction goes in the next year (B270)', () => {
    const returns = ['01-01/2026-03-31', '04-01/2026-06-30', '07-01/2026-09-30'].map((r) => ({ from: `2026-${r.split('/')[0]}`, to: r.split('/')[1]!, reason: 'dicht', isReturn: true }));
    const closedYear = [...returns, { from: '', to: '2026-12-31', reason: 'dicht', isReturn: false, isYear: true }];
    expect(vatCalendar(returns, '2026-10-01').correctionOn('2026-08-10', '2026-11-05')).toBe('2026-11-05');
    expect(vatCalendar(closedYear, '2026-10-01').correctionOn('2026-08-10', '2027-02-05')).toBe('2027-02-05');
    expect(vatCalendar(closedYear).correctionOn('2026-08-10', '2027-02-05')).toBe('2026-12-31');
    // What lies before the start of the books is no closed year, wherever that start is: an opening balance before the returns, or a later day.
    for (const to of ['2025-12-31', '2026-11-30']) {
      const withStart = [{ from: '', to, reason: 'voor de start' }, ...returns];
      expect(vatCalendar(withStart, '2026-10-01').correctionOn('2026-08-10', '2026-11-05')).toBe('2026-11-05');
      expect(vatCalendar(withStart, '2026-10-01').correctionOn('2026-08-10', '2026-08-15')).toBe('2026-10-01');
    }
  });
});
