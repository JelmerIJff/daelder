import { describe, expect, it } from 'vitest';
import { type QuarterBooks } from './quarter-state';
import { importedDateText, importedThrough, outsideReturn, ownVatInImportedQuarterText, splitQuarterWarning } from './split-quarter';
import { quarterRange } from './vat-closing';

const books = (b: Partial<QuarterBooks> = {}): QuarterBooks => ({ locks: [], imports: [], start: null, vatStart: null, ...b });
const xaf = (from: string, to: string) => ({ from, to, format: 'xaf_4_0' });
const ADD_UP =
  'Tel de exacte bedragen van de twee pakketten bij elkaar op en rond daarna pas af. De btw over de dagen uit de auditfile staat nog op Te betalen btw en Te vorderen btw. Boek dat saldo met een memoriaalboeking zonder btw-codes naar Btw-afdracht, anders klopt Btw-afdracht niet met wat je betaalt.';
const LOCK = [{ startDate: '2025-10-01', endDate: '2025-12-31' }];
const outside = (year: number, q: number, b: QuarterBooks) => outsideReturn(quarterRange(year, q), b);

describe('outsideReturn', () => {
  it('is the imported part of a quarter, of which the figures count in its return (B268)', () => {
    const b = books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01', vatStart: '2025-12-01' });
    const q4 = (o: Parameters<typeof outsideReturn>[2] = {}, closed = false) => outsideReturn(quarterRange(2025, 4), closed ? { ...b, locks: LOCK } : b, o);
    const causes = 'Dat is btw van eerdere kwartalen, of btw van de geïmporteerde dagen die je al zelf naar Btw-afdracht hebt geboekt. Is het het laatste, boek je eigen overboeking dan tegen. Anders boek je het saldo met een memoriaalboeking zonder btw-codes naar Btw-afdracht.';
    const open = 'De dagen tot en met 30-11-2025 komen uit de auditfile. Hun cijfers tellen mee in deze aangifte. Vergelijk ze bij het afsluiten met het btw-overzicht van je vorige pakket over die dagen.';
    const closed = 'De cijfers tot en met 30-11-2025 komen uit je vorige pakket en zitten in deze aangifte.';
    expect(q4()).toEqual({ reason: 'imported', through: '2025-11-30', message: open });
    const sortOut = 'Zoek in je vorige pakket uit waar dat verschil vandaan komt, en boek het met een memoriaalboeking zonder btw-codes naar de rekening waar het hoort.';
    const left = 'Er staat nog een saldo op Te betalen btw of Te vorderen btw';
    expect(q4({ balanceLeft: 'books' })).toEqual({ reason: 'imported', through: '2025-11-30', message: `${open} Na het afsluiten staat er nog een saldo op Te betalen btw of Te vorderen btw. ${causes}`, balanceLeft: true });
    // The figures can still change while the quarter is open: the form says what they differ from.
    expect(q4({ balanceLeft: 'figures' })).toEqual({ reason: 'imported', through: '2025-11-30', message: open });
    expect(q4({ balanceLeft: 'both' })).toEqual(q4({ balanceLeft: 'books' }));
    expect(q4({ withPrior: true }, true)).toEqual({ reason: 'imported', through: '2025-11-30', message: closed });
    expect(q4({ withPrior: true, balanceLeft: 'books' }, true)).toEqual({ reason: 'imported', through: '2025-11-30', message: `${closed} ${left}. ${causes}`, balanceLeft: true });
    expect(q4({ withPrior: true, balanceLeft: 'figures' }, true)).toEqual({
      reason: 'imported',
      through: '2025-11-30',
      message: `${closed} ${left}: de btw in de cijfers van je vorige pakket is anders dan wat de auditfile in die dagen op de btw-rekeningen zette. ${sortOut}`,
      balanceLeft: true,
    });
    expect(q4({ withPrior: true, balanceLeft: 'both' }, true)?.message).toBe(
      `${closed} ${left}. ${causes} Daarnaast is de btw in de cijfers van je vorige pakket anders dan wat de auditfile in die dagen op de btw-rekeningen zette. ${sortOut}`,
    );
  });

  it('is not in the return of a quarter that was closed without those figures', () => {
    const b = books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01', vatStart: '2025-12-01', locks: LOCK });
    expect(outside(2025, 4, b)).toEqual({
      reason: 'imported',
      through: '2025-11-30',
      message: `De cijfers tot en met 30-11-2025 zitten niet in deze aangifte, want die dagen komen uit de auditfile. Neem ze over uit je vorige pakket en tel ze erbij op voordat je aangifte doet, ook bij een suppletie. ${ADD_UP}`,
    });
    expect([1, 2, 3].map((q) => outside(2025, q, b))).toEqual([null, null, null]);
    expect(outside(2026, 1, b)).toBeNull();
  });

  it('is the part of a quarter before the start of the VAT in Daelder', () => {
    expect(outside(2025, 4, books({ start: '2025-11-14', vatStart: '2025-11-15' }))).toEqual({
      reason: 'before_start',
      through: '2025-11-14',
      message: 'De cijfers tot en met 14-11-2025 zitten niet in deze aangifte, want je boekhouding in Daelder begint op 15-11-2025. Had je daarvoor al btw aan te geven, neem die dan over uit je vorige pakket en tel die erbij op voordat je aangifte doet, ook bij een suppletie.',
    });
  });

  it('is nothing for a start on the first day of a quarter, without a start, and for a quarter before it', () => {
    expect(outside(2025, 4, books({ start: '2025-10-01', vatStart: '2025-10-01' }))).toBeNull();
    expect(outside(2025, 4, books())).toBeNull();
    expect(outside(2025, 3, books({ start: '2025-11-15', vatStart: '2025-11-15' }))).toBeNull();
  });

  it('is the whole of an open or closed quarter that lies before the start of the VAT in Daelder', () => {
    const early = { start: '2025-09-30', vatStart: '2025-11-15' };
    const whole = {
      reason: 'before_start',
      through: '2025-09-30',
      message: 'Dit hele kwartaal ligt voor de dag waarop je boekhouding in Daelder begint, 15-11-2025, dus de cijfers ervan zitten niet in deze aangifte. Had je toen al btw aan te geven, neem die dan over uit je vorige pakket en tel die erbij op voordat je aangifte doet, ook bij een suppletie.',
    };
    expect(outside(2025, 3, books(early))).toEqual(whole);
    expect(outside(2025, 3, books({ ...early, locks: [{ startDate: '2025-07-01', endDate: '2025-09-30' }] }))).toEqual(whole);
    expect(outside(2025, 4, books(early))).toMatchObject({ through: '2025-11-14' });
    expect(outside(2025, 2, books(early))).toBeNull();
    // A closed year has a lock over all of it, also over the quarters before the start, which have no return.
    const year = [{ startDate: '2025-01-01', endDate: '2025-12-31' }];
    expect([1, 2, 3, 4].map((q) => outside(2025, q, books({ ...early, locks: year }))?.through ?? null)).toEqual([null, null, '2025-09-30', '2025-11-14']);
  });

  it('runs to the start of the VAT in Daelder when that is later in the quarter than the end of the auditfile', () => {
    const b = (vatStart: string, locks: QuarterBooks['locks'] = []) => books({ imports: [xaf('2025-01-01', '2025-10-31')], start: '2025-01-01', vatStart, locks });
    const gap = 'De dagen daarna tot en met 14-12-2025 zitten er niet in, want je boekhouding in Daelder begint op 15-12-2025. Had je toen al btw aan te geven, neem die dan over uit je vorige pakket en tel die erbij op voordat je aangifte doet, ook bij een suppletie.';
    expect(outside(2025, 4, b('2025-12-15'))).toMatchObject({ through: '2025-12-14', message: expect.stringMatching(/^De dagen tot en met 31-10-2025 komen uit de auditfile\. .* die dagen\. De dagen daarna/) });
    expect(outside(2025, 4, b('2025-12-15'))?.message).toContain(gap);
    expect(outsideReturn(quarterRange(2025, 4), b('2025-12-15', LOCK), { withPrior: true })?.message).toBe(`De cijfers tot en met 31-10-2025 komen uit je vorige pakket en zitten in deze aangifte. ${gap}`);
    expect(outside(2025, 4, b('2025-12-15', LOCK))).toEqual({
      reason: 'imported',
      through: '2025-12-14',
      message: `De cijfers tot en met 14-12-2025 zitten niet in deze aangifte: de dagen tot en met 31-10-2025 komen uit de auditfile, en je boekhouding in Daelder begint pas op 15-12-2025. Neem ze over uit je vorige pakket en tel ze erbij op voordat je aangifte doet, ook bij een suppletie. ${ADD_UP}`,
    });
    expect(outside(2025, 4, b('2026-01-01'))).toMatchObject({ reason: 'imported', through: '2025-12-31' });
    expect(outside(2025, 4, b('2025-02-01'))).toMatchObject({ reason: 'imported', through: '2025-10-31' });
  });

  it('is the part up to the end of an auditfile that lies strictly inside the quarter', () => {
    const b = books({ imports: [xaf('2025-10-10', '2025-11-20')], start: '2025-10-10', vatStart: '2025-11-21' });
    expect(outside(2025, 4, b)).toMatchObject({ reason: 'imported', through: '2025-11-20' });
    expect(outside(2025, 3, b)).toBeNull();
  });

  it('is nothing for a quarter that was filed with the previous package, also when Daelder has the VAT from a day in it', () => {
    const b = books({ imports: [xaf('2025-02-15', '2025-11-30')], start: '2025-01-10', vatStart: '2025-01-10' });
    expect([1, 2, 3].map((q) => outside(2025, q, b))).toEqual([null, null, null]);
  });
});

describe('a quarter without a return any more (B270)', () => {
  const exempt = { locks: [], imports: [{ from: '2026-01-01', to: '2026-10-31', format: 'xaf_4_0' }], start: '2026-01-01', vatStart: null, vatExemptFrom: '2026-10-01' };
  const q4 = { start: '2026-10-01', end: '2026-12-31' };
  it('has nothing that its return could miss, also after its year was closed', () => {
    for (const books of [exempt, { ...exempt, locks: [{ startDate: '2026-01-01', endDate: '2026-12-31' }] }]) {
      expect([outsideReturn(q4, books), importedThrough(q4, books)]).toEqual([null, null]);
    }
  });
});

describe('importedThrough', () => {
  const through = (year: number, q: number, b: QuarterBooks) => importedThrough(quarterRange(year, q), b);

  it('is the last imported day of a quarter that is closed here and of which an auditfile ends inside it', () => {
    const b = books({ imports: [xaf('2025-01-01', '2025-11-30')], start: '2025-01-01', vatStart: '2025-12-01' });
    expect([through(2025, 3, b), through(2025, 4, b), through(2025, 4, { ...b, locks: LOCK }), through(2026, 1, b)]).toEqual([null, '2025-11-30', '2025-11-30', null]);
    // Also when the start was set later: the figures are about the imported days only.
    expect(through(2025, 4, { ...b, vatStart: '2025-12-15' })).toBe('2025-11-30');
  });

  it('is nothing for an auditfile up to the last day of a quarter, and around an opening balance', () => {
    expect(through(2025, 4, books({ imports: [xaf('2025-01-01', '2025-12-31')], start: '2025-01-01' }))).toBeNull();
    expect(through(2025, 4, books({ imports: [{ from: '2025-01-01', to: '2025-11-30', format: 'opening_balance' }], start: '2025-12-01' }))).toBeNull();
    expect(through(2025, 4, books({ start: '2025-11-15', vatStart: '2025-11-15' }))).toBeNull();
  });
});

describe('ownVatInImportedQuarterText', () => {
  const rest = 'Het kwartaal is met je vorige pakket aangegeven, dus deze btw zit in geen aangifte van Daelder. Verbeter die aangifte zelf: tot en met EUR 1.000 tel je het bedrag bij je volgende aangifte op, daarboven doe je een suppletie. Boek het bedrag daarna met een memoriaalboeking zonder btw-codes naar Btw-afdracht.';
  it.each([
    [1, -21000, `In dit kwartaal staat 1 boeking van jezelf met btw, per saldo EUR 210,00 terug. ${rest}`],
    [2, 1050000, `In dit kwartaal staan 2 boekingen van jezelf met btw, per saldo EUR 10.500,00 te betalen. ${rest}`],
    [2, 0, 'In dit kwartaal staan 2 boekingen van jezelf met btw, per saldo geen btw. Het kwartaal is met je vorige pakket aangegeven, dus deze boekingen zitten in geen aangifte van Daelder. Kijk na of die aangifte daardoor verandert, en verbeter haar dan zelf.'],
    [1, 0, 'In dit kwartaal staat 1 boeking van jezelf met btw, per saldo geen btw. Het kwartaal is met je vorige pakket aangegeven, dus deze boeking zit in geen aangifte van Daelder. Kijk na of die aangifte daardoor verandert, en verbeter haar dan zelf.'],
  ])('%i with %i cents', (count, netVatCents, text) => expect(ownVatInImportedQuarterText({ count, netVatCents })).toBe(text));

  it('ends with what the user recorded about it (B266)', () => {
    const text = (handled: Parameters<typeof ownVatInImportedQuarterText>[0]['handled']) => ownVatInImportedQuarterText({ count: 1, netVatCents: -21000, handled });
    const plain = ownVatInImportedQuarterText({ count: 1, netVatCents: -21000 });
    expect(text(null)).toBe(plain);
    expect(text({ at: '2026-03-02', by: 'Jan', note: 'Suppletie gedaan' })).toBe(`${plain} Afgehandeld op 02-03-2026 door Jan. Notitie: Suppletie gedaan`);
    expect(text({ at: '2026-03-02', by: null, note: null })).toBe(`${plain} Afgehandeld op 02-03-2026.`);
  });
});

describe('splitQuarterWarning', () => {
  it('says that the quarter is closed here with the figures of the imported days when the auditfile stops inside a quarter', () => {
    expect(splitQuarterWarning('2025-11-30')).toBe(
      'De auditfile loopt tot en met 30-11-2025, en dat is niet de laatste dag van een btw-kwartaal. Kwartaal 4 van 2025 sluit je af in Daelder, met de cijfers van de dagen tot en met 30-11-2025 erbij. Daelder vult die in uit de auditfile. Vergelijk ze bij het afsluiten met het btw-overzicht van je vorige pakket over die dagen.',
    );
    expect(splitQuarterWarning('2025-12-31')).toBeNull();
    expect(splitQuarterWarning('2025-09-30')).toBeNull();
  });
});

describe('importedDateText', () => {
  it('names the last imported day, what cannot become final, and the first day that can', () => {
    const inside = { where: 'inside', through: '2025-11-30' } as const;
    expect(importedDateText(inside, 'de factuur')).toBe('Deze datum ligt in de periode die uit je vorige pakket komt, tot en met 30-11-2025. Met deze datum kan de factuur niet definitief worden. Kies een datum vanaf 01-12-2025.');
    expect(importedDateText(inside, 'de bon')).toContain('kan de bon niet definitief worden');
  });
  it('says of a day before the period that it is in the opening balance', () => {
    expect(importedDateText({ where: 'before', from: '2025-02-15' }, 'de boeking')).toBe('Deze datum ligt voor de geïmporteerde periode. Wat daarvoor is gebeurd, zit al in de beginbalans van de auditfile.');
  });
});
