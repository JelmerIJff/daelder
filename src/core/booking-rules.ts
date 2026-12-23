import { type Cents } from './money';
import { normalizeIban } from './bank-statement';

/**
 * Booking rules (SPEC.md 7): "counterparty contains X > book on account Y with VAT code Z". A rule
 * fills in a proposal; it never books by itself (PLAN.md 1.7). The first matching active rule wins:
 * lowest priority number first, then name, then id, so the outcome never depends on database order.
 */

export type RuleField = 'counterparty_name' | 'counterparty_iban' | 'description';
export type RuleOperator = 'contains' | 'equals';
export type RuleDirection = 'in' | 'out' | 'any';
export type RuleAction = 'book' | 'private';

export interface BookingRuleDef {
  id: string;
  name: string;
  priority: number;
  matchField: RuleField;
  matchOperator: RuleOperator;
  matchValue: string;
  direction: RuleDirection;
  action: RuleAction;
  ledgerAccountId: string | null;
  vatCodeId: string | null;
  isActive: boolean;
}

export interface RuleTransaction {
  amountCents: Cents;
  counterpartyName: string | null;
  counterpartyIban: string | null;
  description: string | null;
}

const text = (s: string | null) => (s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

function fieldValue(field: RuleField, tx: RuleTransaction): string {
  if (field === 'counterparty_iban') return normalizeIban(tx.counterpartyIban) ?? '';
  return text(field === 'counterparty_name' ? tx.counterpartyName : tx.description);
}

export function ruleMatches(rule: BookingRuleDef, tx: RuleTransaction): boolean {
  if (!rule.isActive) return false;
  if (rule.direction === 'in' && tx.amountCents <= 0) return false;
  if (rule.direction === 'out' && tx.amountCents >= 0) return false;
  const want = rule.matchField === 'counterparty_iban' ? (normalizeIban(rule.matchValue) ?? '') : text(rule.matchValue);
  const have = fieldValue(rule.matchField, tx);
  if (!want || !have) return false;
  return rule.matchOperator === 'equals' ? have === want : have.includes(want);
}

export function sortRules<T extends Pick<BookingRuleDef, 'priority' | 'name' | 'id'>>(rules: readonly T[]): T[] {
  return [...rules].sort((a, b) => a.priority - b.priority || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function findBookingRule<T extends BookingRuleDef>(tx: RuleTransaction, rules: readonly T[]): T | null {
  return sortRules(rules).find((r) => ruleMatches(r, tx)) ?? null;
}

/** Dutch error messages; empty when the rule is valid. Account and VAT code ids are checked by the service. */
export function validateBookingRule(rule: Pick<BookingRuleDef, 'priority' | 'matchValue' | 'action' | 'ledgerAccountId' | 'vatCodeId'>): string[] {
  const errors: string[] = [];
  if (!rule.matchValue.trim()) errors.push('Vul in waarop de regel moet passen.');
  if (!Number.isSafeInteger(rule.priority) || rule.priority < 0 || rule.priority > 10000) errors.push('De prioriteit is een geheel getal van 0 tot en met 10000.');
  if (rule.action === 'book' && !rule.ledgerAccountId) errors.push('Kies de grootboekrekening.');
  if (rule.action === 'private' && (rule.ledgerAccountId || rule.vatCodeId)) errors.push('Een privéregel boekt op de privérekeningen; laat rekening en btw-code leeg.');
  return errors;
}
