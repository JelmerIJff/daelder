import { type JournalLineDraft, validateJournalLines } from './journal';
import { type Cents, formatEuro } from './money';
import { normalizeVatId } from './reports';
import { type PartyForInvoice, customerRefusal } from './sales-invoice';
import { type VatCodeDef, needsCustomerVatId } from './vat';

/**
 * Memoriaal (manual entry) lines (PLAN.md 5.4, B31). The user picks an account, an amount and
 * optionally a VAT code and a document; rubric and component follow from the code and the account,
 * so a manual entry keeps the same invariants as every other posting:
 * - the VAT accounts hold exactly the VAT of the rubrics (what the VAT closing relies on), apart from a
 *   VAT transfer between the VAT accounts and Btw-afdracht (B38);
 * - debtors and creditors lines refer to the invoice or document they belong to (open items), apart from what settles
 *   a balance that stands there without one (B280);
 * - a sale that needs the customer's VAT id names the customer, and the line keeps that VAT id for the ICP return.
 */

export interface ManualAccount {
  id: string;
  type: string;
  systemRole: string | null;
}

export interface ManualLineSpec {
  account: ManualAccount;
  amountCents: Cents;
  description?: string | null;
  vatCode?: VatCodeDef | null;
  salesInvoiceId?: string | null;
  purchaseDocumentId?: string | null;
  /** The person who is owed the amount, on the account for advances (B147), or the customer of a VAT code that needs their VAT id. */
  contactId?: string | null;
  /** The contact of `contactId` as it is now; only read for a customer. */
  customer?: Pick<PartyForInvoice, 'name' | 'countryCode' | 'vatId'> | null;
}

export interface ManualJournalLine extends JournalLineDraft {
  contactId?: string;
  /** Only on a line with a VAT code that needs it. */
  customerVatId?: string;
  salesInvoiceId: string | null;
  purchaseDocumentId: string | null;
}

export type ManualEntryErrorCode =
  | 'invalid_entry'
  | 'vat_account_needs_vat_code'
  | 'vat_code_not_for_account'
  | 'sales_code_needs_revenue_account'
  | 'purchase_code_needs_cost_account'
  | 'debtors_needs_sales_invoice'
  | 'creditors_needs_purchase_document'
  | 'reference_on_wrong_account'
  | 'contact_on_wrong_account'
  | 'customer_missing'
  | 'customer_vat_id';

/** The message is the Dutch text for the user with `customer_missing`, `customer_vat_id` and a debtors or creditors line without a document. */
export class ManualEntryError extends Error {
  constructor(
    public readonly code: ManualEntryErrorCode,
    public readonly line: number | null,
    message: string,
  ) {
    super(message);
  }
}

const VAT_ACCOUNT_ROLES = new Set(['vat_payable', 'vat_receivable']);
const TRANSFER_ROLES = new Set(['vat_payable', 'vat_receivable', 'vat_settlement']);

/**
 * A VAT transfer (B38): every line is on Te betalen btw, Te vorderen btw or Btw-afdracht without VAT
 * (no code, no rubric), and at least one is on a VAT account. It only moves balances between those
 * accounts (for example balances carried over from an earlier package, O12) and has no effect on a
 * VAT return; the VAT closing leaves it out (app.is_vat_transfer in 0008 is the same rule).
 */
export function isVatTransfer(lines: readonly { systemRole: string | null; hasVat: boolean }[]): boolean {
  return lines.some((l) => l.systemRole !== null && VAT_ACCOUNT_ROLES.has(l.systemRole)) && lines.every((l) => !l.hasVat && l.systemRole !== null && TRANSFER_ROLES.has(l.systemRole));
}

/** Whether an amount brings a balance closer to zero and not past it. */
export function settlesBalance(balanceCents: Cents, amountCents: Cents): boolean {
  return amountCents !== 0 && balanceCents !== 0 && amountCents > 0 === balanceCents < 0 && Math.abs(amountCents) <= Math.abs(balanceCents);
}

const side = (cents: Cents) => `${formatEuro(Math.abs(cents))} ${cents > 0 ? 'debet' : 'credit'}`;

/** A prepayment or credit note of before the start stands on debtors or creditors without a document (B53, B201). */
export interface WithoutDocumentLine {
  accountId: string;
  role: 'debtors' | 'creditors';
  amountCents: Cents;
}

/**
 * Checks the lines on debtors and creditors without a document, one after the other (B280): each may only settle what
 * is there without a document. `balances` has that balance per account, debit positive, and no entry for zero. A refused
 * line does not change what is left.
 */
export function withoutDocumentCheck(balances: ReadonlyMap<string, Cents>): (line: WithoutDocumentLine) => { leftCents: Cents; refusal: string | null } {
  const left = new Map(balances);
  return ({ accountId, role, amountCents }) => {
    const now = left.get(accountId) ?? 0;
    if (settlesBalance(now, amountCents)) {
      const leftCents = now + amountCents;
      left.set(accountId, leftCents);
      return { leftCents, refusal: null };
    }
    const balance = balances.get(accountId) ?? 0;
    const [account, needed, document] = role === 'debtors' ? ['Debiteuren', 'een verkoopfactuur', 'factuur'] : ['Crediteuren', 'een inkoopstuk', 'bon'];
    const rule = `Een regel op ${account} verwijst naar ${needed}. Zonder ${document} kun je alleen verrekenen of afboeken wat daar al zonder ${document} staat`;
    return { leftCents: now, refusal: balance === 0 ? `${rule}, en dat is er niet.` : `${rule}. Dat is ${side(balance)}, dus boek zonder ${document} samen hooguit ${side(-balance)}.` };
  };
}

/**
 * Builds the journal lines of a memoriaal; throws ManualEntryError on the first invalid line. `withoutDocument` has what
 * stands on debtors and creditors without a document, per account (B280).
 */
export function buildManualEntryLines(specs: readonly ManualLineSpec[], withoutDocument: ReadonlyMap<string, Cents> = new Map()): ManualJournalLine[] {
  const check = withoutDocumentCheck(withoutDocument);
  const transfer = isVatTransfer(specs.map((s) => ({ systemRole: s.account.systemRole, hasVat: !!s.vatCode })));
  const lines = specs.map((s, i): ManualJournalLine => {
    const role = s.account.systemRole;
    const fail = (code: ManualEntryErrorCode, message: string) => new ManualEntryError(code, i, message);
    const salesInvoiceId = s.salesInvoiceId ?? null;
    const purchaseDocumentId = s.purchaseDocumentId ?? null;
    if (role === 'debtors') {
      if (purchaseDocumentId) throw fail('reference_on_wrong_account', 'A purchase document belongs on a creditors line');
      const refusal = salesInvoiceId ? null : check({ accountId: s.account.id, role, amountCents: s.amountCents }).refusal;
      if (refusal) throw fail('debtors_needs_sales_invoice', refusal);
    } else if (role === 'creditors') {
      if (salesInvoiceId) throw fail('reference_on_wrong_account', 'A sales invoice belongs on a debtors line');
      const refusal = purchaseDocumentId ? null : check({ accountId: s.account.id, role, amountCents: s.amountCents }).refusal;
      if (refusal) throw fail('creditors_needs_purchase_document', refusal);
    } else if (salesInvoiceId || purchaseDocumentId) {
      throw fail('reference_on_wrong_account', 'Only debtors and creditors lines refer to a document');
    }

    const contactId = s.contactId ?? null;
    const code = s.vatCode ?? null;
    const ofCustomer = code !== null && needsCustomerVatId(code);
    if (contactId && !ofCustomer && role !== 'advances_payable') throw fail('contact_on_wrong_account', 'Only a line on the account for advances or with a code that needs a customer names a contact');
    let vatRubric: JournalLineDraft['vatRubric'] = null;
    let vatComponent: JournalLineDraft['vatComponent'] = null;
    if (transfer) {
      // Rubric-less on purpose: a transfer between the VAT accounts is no VAT posting.
    } else if (role === 'vat_payable' || role === 'vat_receivable') {
      if (!code) throw fail('vat_account_needs_vat_code', 'A line on a VAT account needs a VAT code');
      vatRubric = role === 'vat_payable' ? code.vatRubric : code.deductionRubric;
      if (!vatRubric) throw fail('vat_code_not_for_account', `VAT code ${code.code} has no rubric for this VAT account`);
      vatComponent = 'vat';
    } else if (code) {
      if (role === 'debtors' || role === 'creditors') throw fail('vat_code_not_for_account', 'Debtors and creditors lines carry no VAT code');
      if (code.direction === 'sales' && s.account.type !== 'revenue') throw fail('sales_code_needs_revenue_account', `Sales code ${code.code} belongs on a revenue account`);
      if (code.direction === 'purchase' && s.account.type !== 'expense' && s.account.type !== 'asset') {
        throw fail('purchase_code_needs_cost_account', `Purchase code ${code.code} belongs on an expense or asset account`);
      }
      vatRubric = code.baseRubric;
      vatComponent = vatRubric ? 'base' : null;
    }
    let customerVatId: string | null = null;
    if (ofCustomer) {
      if (!contactId || !s.customer) throw fail('customer_missing', `Btw-code ${code.code} vraagt het btw-id van de klant. Kies bij deze regel de klant.`);
      const refusal = customerRefusal(code, s.customer);
      if (refusal) throw fail('customer_vat_id', refusal);
      customerVatId = normalizeVatId(s.customer.vatId);
    }
    return {
      accountId: s.account.id,
      amountCents: s.amountCents,
      description: s.description ?? null,
      vatCode: code?.code ?? null,
      vatRubric,
      vatComponent,
      ...(contactId ? { contactId } : {}),
      ...(customerVatId ? { customerVatId } : {}),
      salesInvoiceId,
      purchaseDocumentId,
    };
  });
  const errors = validateJournalLines(lines);
  if (errors.length > 0) throw new ManualEntryError('invalid_entry', null, `Invalid manual entry: ${errors.map((e) => e.code).join(', ')}`);
  return lines;
}
