import { type JournalLineDraft, assertValidJournalLines, mergeLines } from './journal';
import { type Cents, assertCents } from './money';
import { type VatCodeDef, type VatTotal, documentVatTotals, vatFromGross, vatOnBase } from './vat';

/** Journal entries per mechanism (PLAN.md paragraph 7). Accounts are passed in as ids. */

export interface DocumentLine {
  /** Revenue account (sales) or expense/asset account (purchase). */
  accountId: string;
  /** Amount excluding VAT. */
  amountCents: Cents;
  vatCode: string;
  description?: string | null;
}

export type DocumentKind = 'invoice' | 'credit_note';

function flip(lines: JournalLineDraft[], kind: DocumentKind): JournalLineDraft[] {
  return kind === 'credit_note' ? lines.map((l) => ({ ...l, amountCents: -l.amountCents })) : lines;
}

function checkDirection(lines: readonly DocumentLine[], codes: ReadonlyMap<string, VatCodeDef>, direction: 'sales' | 'purchase') {
  for (const l of lines) {
    const def = codes.get(l.vatCode);
    if (!def) throw new Error(`Unknown VAT code ${l.vatCode}`);
    if (def.direction !== direction) throw new Error(`VAT code ${l.vatCode} is not a ${direction} code`);
  }
}

/**
 * Sales invoice or credit note. D Debtors (gross); C Revenue per line (base rubric); C VAT payable per code.
 * A credit note with the same lines is the exact mirror image of the invoice.
 */
export function buildSalesEntry(input: {
  kind: DocumentKind;
  lines: readonly DocumentLine[];
  codes: ReadonlyMap<string, VatCodeDef>;
  accounts: { debtors: string; vatPayable: string };
  /** The VAT per code as printed on the document; computed from the lines when left out. */
  vatTotals?: readonly VatTotal[];
}): JournalLineDraft[] {
  const { lines, codes, accounts } = input;
  checkDirection(lines, codes, 'sales');
  const out: JournalLineDraft[] = [];
  let gross = 0;
  for (const l of lines) {
    const def = codes.get(l.vatCode)!;
    out.push({
      accountId: l.accountId,
      amountCents: -l.amountCents,
      vatCode: def.code,
      vatRubric: def.baseRubric,
      vatComponent: def.baseRubric ? 'base' : null,
    });
    gross += l.amountCents;
  }
  for (const t of input.vatTotals ?? documentVatTotals(lines, codes)) {
    const def = codes.get(t.vatCode)!;
    if (def.mechanism === 'reverse_charge') throw new Error('Reverse charge is a purchase mechanism');
    if (t.chargedVatCents !== 0) {
      out.push({
        accountId: accounts.vatPayable,
        amountCents: -t.chargedVatCents,
        vatCode: def.code,
        vatRubric: def.vatRubric,
        vatComponent: def.vatRubric ? 'vat' : null,
      });
      gross += t.chargedVatCents;
    }
  }
  out.unshift({ accountId: accounts.debtors, amountCents: gross });
  const entry = flip(mergeLines(out), input.kind);
  assertValidJournalLines(entry);
  return entry;
}

export interface PurchaseLine extends DocumentLine {
  /**
   * VAT as stated on the document for this line (charged codes only). Give it for all lines of a
   * code or for none; omitted, VAT is computed per code.
   */
  vatCents?: Cents;
  /** For how many lines of the supplier's document this line stands, 1 when left out (B243). */
  documentLineCount?: number;
}

/** The most lines of a document one line can stand for: the margin of one line stays near EUR 3. */
export const MAX_DOCUMENT_LINE_COUNT = 500;

/**
 * How far the stated VAT of a line that stands for `documentLineCount` lines may be from the computed VAT (B243).
 * Rounding moves the VAT of one line of the document by at most half a cent, and by (1 + rate) / 2 cent when the
 * supplier takes it out of a price including VAT: 0.605 cent at 21%. The computed VAT is rounded itself, which is
 * another half cent. A line for one line keeps its cent (B8a).
 */
function roundingMargin(documentLineCount: number, rateBps: number): Cents {
  const twentyThousandths = documentLineCount * (10_000 + rateBps) + 10_000;
  return Math.max(1, (twentyThousandths - (twentyThousandths % 20_000)) / 20_000);
}

export class StatedVatError extends Error {
  constructor(
    message: string,
    /** Set when the amount itself is outside the margin. `countExplains`: a higher number of document lines can make it fit. */
    public readonly difference: { vatCode: string; statedCents: Cents; computedCents: Cents; countExplains: boolean } | null = null,
    /** Set when only some of the lines with this code have their VAT. */
    public readonly partOfCode: string | null = null,
  ) {
    super(message);
  }
}

/**
 * VAT per code as stated on a purchase document. A supplier may round per line, so the stated
 * total may differ from the computed total by the rounding of each line of that document, and by one cent for
 * a line that stands for one (B8a, B243); more is an input error. The app has one line per rate, so a line
 * says for how many it stands.
 */
export function statedVatPerCode(lines: readonly PurchaseLine[], codes: ReadonlyMap<string, VatCodeDef>): Map<string, Cents> {
  const groups = new Map<string, PurchaseLine[]>();
  for (const l of lines) groups.set(l.vatCode, [...(groups.get(l.vatCode) ?? []), l]);
  const out = new Map<string, Cents>();
  for (const [code, group] of groups) {
    const withVat = group.filter((l) => l.vatCents !== undefined);
    if (withVat.length === 0) continue;
    const def = codes.get(code);
    if (!def) throw new Error(`Unknown VAT code ${code}`);
    if (def.mechanism !== 'charged') throw new StatedVatError(`VAT code ${code} has no charged VAT; do not state an amount`);
    if (withVat.length !== group.length) throw new StatedVatError(`State the VAT on all lines of code ${code} or on none`, null, code);
    let total = 0n;
    let base = 0;
    let margin = 0;
    for (const l of withVat) {
      const count = l.documentLineCount ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > MAX_DOCUMENT_LINE_COUNT) throw new Error(`documentLineCount must be 1 to ${MAX_DOCUMENT_LINE_COUNT}`);
      margin += roundingMargin(count, def.rateBps);
      assertCents(l.vatCents!, 'vatCents');
      total += BigInt(l.vatCents!);
      base += l.amountCents;
    }
    const stated = Number(total);
    const computed = vatOnBase(base, def.rateBps);
    if (Math.abs(stated - computed) > margin) {
      throw new StatedVatError(`Stated VAT ${stated} for ${code} differs from ${computed} by more than the rounding margin of ${margin} cent(s)`, {
        vatCode: code,
        statedCents: stated,
        computedCents: computed,
        countExplains: Math.abs(stated - computed) <= group.length * roundingMargin(MAX_DOCUMENT_LINE_COUNT, def.rateBps),
      });
    }
    out.set(code, stated);
  }
  return out;
}

/**
 * Purchase invoice or credit note.
 * charged: D Expense; D VAT receivable (5b); C Creditors.
 * reverse charge: D Expense (base rubric); D VAT receivable (5b); C VAT payable (VAT rubric); C Creditors.
 * none: D Expense; C Creditors.
 */
export function buildPurchaseEntry(input: {
  kind: DocumentKind;
  lines: readonly PurchaseLine[];
  codes: ReadonlyMap<string, VatCodeDef>;
  accounts: { creditors: string; vatPayable: string; vatReceivable: string };
}): JournalLineDraft[] {
  const { lines, codes, accounts } = input;
  checkDirection(lines, codes, 'purchase');
  const out: JournalLineDraft[] = [];
  let payable = 0;
  for (const l of lines) {
    const def = codes.get(l.vatCode)!;
    out.push({
      accountId: l.accountId,
      amountCents: l.amountCents,
      vatCode: def.code,
      vatRubric: def.baseRubric,
      vatComponent: def.baseRubric ? 'base' : null,
    });
    payable += l.amountCents;
  }
  const stated = statedVatPerCode(lines, codes);
  for (const t of documentVatTotals(lines, codes)) {
    const def = codes.get(t.vatCode)!;
    if (def.mechanism === 'charged') {
      const vat = stated.get(def.code) ?? t.vatCents;
      if (vat !== 0) {
        out.push({
          accountId: accounts.vatReceivable,
          amountCents: vat,
          vatCode: def.code,
          vatRubric: def.deductionRubric,
          vatComponent: def.deductionRubric ? 'vat' : null,
        });
        payable += vat;
      }
    } else if (def.mechanism === 'reverse_charge' && t.vatCents !== 0) {
      out.push({
        accountId: accounts.vatReceivable,
        amountCents: t.vatCents,
        vatCode: def.code,
        vatRubric: def.deductionRubric,
        vatComponent: def.deductionRubric ? 'vat' : null,
      });
      out.push({
        accountId: accounts.vatPayable,
        amountCents: -t.vatCents,
        vatCode: def.code,
        vatRubric: def.vatRubric,
        vatComponent: def.vatRubric ? 'vat' : null,
      });
    }
  }
  out.push({ accountId: accounts.creditors, amountCents: -payable });
  const entry = flip(mergeLines(out), input.kind);
  assertValidJournalLines(entry);
  return entry;
}

/**
 * A bank transaction booked directly on an account with a VAT code. `grossCents` is signed as on
 * the bank statement: negative is money out. The VAT is taken out of the gross amount.
 * Purchase codes: D Expense; D VAT receivable; C Bank. Sales codes: D Bank; C Revenue; C VAT payable.
 * Reverse charge: the gross amount is the base and VAT is self-assessed.
 */
export function buildBankDirectEntry(input: DirectLinesInput & { bankAccountId: string }): JournalLineDraft[] {
  const entry = mergeLines([{ accountId: input.bankAccountId, amountCents: input.grossCents }, ...bankDirectLines(input)]);
  assertValidJournalLines(entry);
  return entry;
}

interface DirectLinesInput {
  grossCents: Cents;
  accountId: string;
  vatCode: string;
  codes: ReadonlyMap<string, VatCodeDef>;
  accounts: { vatPayable: string; vatReceivable: string };
}

/** The lines of `buildBankDirectEntry` without the bank: together minus the gross amount. A line can be zero. */
export function bankDirectLines(input: DirectLinesInput): JournalLineDraft[] {
  const { grossCents, codes, accounts } = input;
  assertCents(grossCents, 'gross');
  const def = codes.get(input.vatCode);
  if (!def) throw new Error(`Unknown VAT code ${input.vatCode}`);
  const out: JournalLineDraft[] = [];
  if (def.direction === 'purchase') {
    const spent = -grossCents;
    if (def.mechanism === 'charged') {
      const { baseCents, vatCents } = vatFromGross(spent, def.rateBps);
      out.push({ accountId: input.accountId, amountCents: baseCents, vatCode: def.code, vatRubric: def.baseRubric, vatComponent: def.baseRubric ? 'base' : null });
      out.push({ accountId: accounts.vatReceivable, amountCents: vatCents, vatCode: def.code, vatRubric: def.deductionRubric, vatComponent: def.deductionRubric ? 'vat' : null });
    } else {
      out.push({ accountId: input.accountId, amountCents: spent, vatCode: def.code, vatRubric: def.baseRubric, vatComponent: def.baseRubric ? 'base' : null });
      if (def.mechanism === 'reverse_charge') {
        const vat = vatOnBase(spent, def.rateBps);
        out.push({ accountId: accounts.vatReceivable, amountCents: vat, vatCode: def.code, vatRubric: def.deductionRubric, vatComponent: 'vat' });
        out.push({ accountId: accounts.vatPayable, amountCents: -vat, vatCode: def.code, vatRubric: def.vatRubric, vatComponent: 'vat' });
      }
    }
  } else {
    if (def.mechanism === 'reverse_charge') throw new Error('Reverse charge is a purchase mechanism');
    const received = grossCents;
    const { baseCents, vatCents } = def.mechanism === 'charged' ? vatFromGross(received, def.rateBps) : { baseCents: received, vatCents: 0 };
    out.push({ accountId: input.accountId, amountCents: -baseCents, vatCode: def.code, vatRubric: def.baseRubric, vatComponent: def.baseRubric ? 'base' : null });
    out.push({ accountId: accounts.vatPayable, amountCents: -vatCents, vatCode: def.code, vatRubric: def.vatRubric, vatComponent: def.vatRubric ? 'vat' : null });
  }
  return out;
}

/** Bank payment of an open item. Received: D Bank; C Debtors. Paid: D Creditors; C Bank. */
export function buildSettlementEntry(input: {
  amountCents: Cents;
  bankAccountId: string;
  counterAccountId: string;
}): JournalLineDraft[] {
  assertCents(input.amountCents);
  const entry = [
    { accountId: input.bankAccountId, amountCents: input.amountCents },
    { accountId: input.counterAccountId, amountCents: -input.amountCents },
  ];
  assertValidJournalLines(entry);
  return entry;
}

/** Private bank transaction. Out: D Private withdrawals; C Bank. In: D Bank; C Private deposits. */
export function buildPrivateBankEntry(input: {
  amountCents: Cents;
  bankAccountId: string;
  accounts: { privateWithdrawals: string; privateDeposits: string };
}): JournalLineDraft[] {
  assertCents(input.amountCents);
  const counter = input.amountCents < 0 ? input.accounts.privateWithdrawals : input.accounts.privateDeposits;
  const entry = [
    { accountId: input.bankAccountId, amountCents: input.amountCents },
    { accountId: counter, amountCents: -input.amountCents },
  ];
  assertValidJournalLines(entry);
  return entry;
}

/** A purchase document paid with private money: D Creditors; C Private deposits. */
export function buildPrivatePaymentEntry(input: {
  amountCents: Cents;
  accounts: { creditors: string; privateDeposits: string };
}): JournalLineDraft[] {
  assertCents(input.amountCents);
  const entry = [
    { accountId: input.accounts.creditors, amountCents: input.amountCents },
    { accountId: input.accounts.privateDeposits, amountCents: -input.amountCents },
  ];
  assertValidJournalLines(entry);
  return entry;
}
