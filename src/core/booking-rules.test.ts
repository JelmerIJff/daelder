import { describe, expect, it } from 'vitest';
import { type BookingRuleDef, type RuleTransaction, findBookingRule, ruleMatches, validateBookingRule } from './booking-rules';

// Invented data only.

const rule = (over: Partial<BookingRuleDef>): BookingRuleDef => ({
  id: 'r',
  name: 'Regel',
  priority: 100,
  matchField: 'counterparty_name',
  matchOperator: 'contains',
  matchValue: 'cloudhost',
  direction: 'any',
  action: 'book',
  ledgerAccountId: 'acc-4220',
  vatCodeId: 'vat-i21',
  isActive: true,
  ...over,
});

const tx = (over: Partial<RuleTransaction> = {}): RuleTransaction => ({
  amountCents: -1210,
  counterpartyName: 'Cloudhost  Noord B.V.',
  counterpartyIban: 'NL63XBNK0000001002',
  description: 'Bestelling 0700063 hosting',
  ...over,
});

describe('ruleMatches', () => {
  it.each([
    ['contains, case and spaces ignored', rule({ matchValue: 'CLOUDHOST noord' }), tx(), true],
    ['contains does not match', rule({ matchValue: 'serverpark' }), tx(), false],
    ['equals the whole name', rule({ matchOperator: 'equals', matchValue: 'cloudhost noord b.v.' }), tx(), true],
    ['equals is not contains', rule({ matchOperator: 'equals', matchValue: 'cloudhost' }), tx(), false],
    ['IBAN with spaces', rule({ matchField: 'counterparty_iban', matchOperator: 'equals', matchValue: 'nl63 xbnk 0000 0010 02' }), tx(), true],
    ['description contains', rule({ matchField: 'description', matchValue: 'hosting' }), tx(), true],
    ['direction out matches a payment', rule({ direction: 'out' }), tx(), true],
    ['direction in does not match a payment', rule({ direction: 'in' }), tx(), false],
    ['direction in matches a receipt', rule({ direction: 'in' }), tx({ amountCents: 500 }), true],
    ['missing field never matches', rule({}), tx({ counterpartyName: null }), false],
    ['inactive rule never matches', rule({ isActive: false }), tx(), false],
    ['empty value never matches', rule({ matchValue: '   ' }), tx(), false],
  ])('%s', (_n, r, t, expected) => {
    expect(ruleMatches(r, t)).toBe(expected);
  });
});

describe('findBookingRule', () => {
  it('takes the rule with the lowest priority number; on equal priority the name, then the id', () => {
    const rules = [
      rule({ id: 'c', name: 'Hosting algemeen', priority: 200, matchField: 'description', matchValue: 'hosting' }),
      rule({ id: 'b', name: 'Zz cloudhost', priority: 100 }),
      rule({ id: 'a', name: 'Aa cloudhost', priority: 100 }),
    ];
    expect(findBookingRule(tx(), rules)?.id).toBe('a');
    expect(findBookingRule(tx({ counterpartyName: 'Iemand anders' }), rules)?.id).toBe('c');
    expect(findBookingRule(tx({ counterpartyName: 'Iemand anders', description: null }), rules)).toBeNull();
    expect(findBookingRule(tx(), [])).toBeNull();
  });

  it('skips inactive rules and falls through to the next', () => {
    const rules = [rule({ id: 'off', priority: 1, isActive: false }), rule({ id: 'on', priority: 2 })];
    expect(findBookingRule(tx(), rules)?.id).toBe('on');
  });
});

describe('validateBookingRule', () => {
  it.each([
    ['a complete book rule', {}, []],
    ['a private rule without account', { action: 'private', ledgerAccountId: null, vatCodeId: null }, []],
    ['book without account', { ledgerAccountId: null }, ['Kies de grootboekrekening.']],
    ['private with account', { action: 'private' }, ['Een privéregel boekt op de privérekeningen; laat rekening en btw-code leeg.']],
    ['empty match value', { matchValue: ' ' }, ['Vul in waarop de regel moet passen.']],
    ['priority out of range', { priority: -1 }, ['De prioriteit is een geheel getal van 0 tot en met 10000.']],
  ] as const)('%s', (_n, over, errors) => {
    expect(validateBookingRule(rule(over as Partial<BookingRuleDef>))).toEqual(errors);
  });
});
