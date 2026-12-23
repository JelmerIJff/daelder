import { type VatCodeDef } from './vat';

/** Name of an administration until its owner enters one in the first setup. */
export const UNNAMED_ADMINISTRATION = 'Mijn bedrijf';

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type SystemRole =
  | 'debtors'
  | 'creditors'
  | 'vat_receivable'
  | 'vat_payable'
  | 'vat_settlement'
  | 'equity'
  | 'private_deposits'
  | 'private_withdrawals'
  | 'transfers'
  | 'suspense'
  | 'payment_differences'
  | 'fx_differences'
  | 'vat_rounding';

export interface LedgerAccountDef {
  code: string;
  name: string;
  type: AccountType;
  systemRole: SystemRole | null;
  defaultVatCode: string | null;
}

/** Standard chart of accounts for a Dutch sole proprietorship (PLAN.md paragraph 6). */
export const STANDARD_CHART: readonly LedgerAccountDef[] = [
  { code: '0100', name: 'Computers en apparatuur', type: 'asset', systemRole: null, defaultVatCode: 'I21' },
  { code: '0110', name: 'Afschrijving computers en apparatuur', type: 'asset', systemRole: null, defaultVatCode: null },
  { code: '0120', name: 'Inventaris', type: 'asset', systemRole: null, defaultVatCode: 'I21' },
  { code: '0130', name: 'Afschrijving inventaris', type: 'asset', systemRole: null, defaultVatCode: null },
  { code: '0500', name: 'Eigen vermogen', type: 'equity', systemRole: 'equity', defaultVatCode: null },
  { code: '0510', name: 'Privéstortingen', type: 'equity', systemRole: 'private_deposits', defaultVatCode: null },
  { code: '0520', name: 'Privé-opnamen', type: 'equity', systemRole: 'private_withdrawals', defaultVatCode: null },
  { code: '0530', name: 'Privé: inkomstenbelasting en Zvw', type: 'equity', systemRole: null, defaultVatCode: null },
  { code: '1000', name: 'Bank', type: 'asset', systemRole: null, defaultVatCode: null },
  { code: '1090', name: 'Kruisposten', type: 'asset', systemRole: 'transfers', defaultVatCode: null },
  { code: '1100', name: 'Debiteuren', type: 'asset', systemRole: 'debtors', defaultVatCode: null },
  { code: '1190', name: 'Overige vorderingen', type: 'asset', systemRole: null, defaultVatCode: null },
  { code: '1400', name: 'Te vorderen btw', type: 'asset', systemRole: 'vat_receivable', defaultVatCode: null },
  { code: '1500', name: 'Te betalen btw', type: 'liability', systemRole: 'vat_payable', defaultVatCode: null },
  { code: '1550', name: 'Btw-afdracht', type: 'liability', systemRole: 'vat_settlement', defaultVatCode: null },
  { code: '1600', name: 'Crediteuren', type: 'liability', systemRole: 'creditors', defaultVatCode: null },
  { code: '1690', name: 'Overige schulden', type: 'liability', systemRole: null, defaultVatCode: null },
  { code: '1990', name: 'Vraagposten', type: 'asset', systemRole: 'suspense', defaultVatCode: null },
  { code: '4100', name: 'Huisvesting en werkruimte', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4200', name: 'Kantoorkosten', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4210', name: 'Software en abonnementen', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4220', name: 'Hosting en domeinen', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4230', name: 'Telefoon en internet', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4240', name: 'Kleine apparatuur (tot EUR 450)', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4300', name: 'Reclame en marketing', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4310', name: 'Representatie en relatiegeschenken', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4320', name: 'Eten en drinken zakelijk', type: 'expense', systemRole: null, defaultVatCode: 'IGEEN' },
  { code: '4400', name: 'Reis- en verblijfkosten', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4500', name: 'Administratie en advies', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4510', name: 'Verzekeringen', type: 'expense', systemRole: null, defaultVatCode: 'IGEEN' },
  { code: '4520', name: 'Bankkosten', type: 'expense', systemRole: null, defaultVatCode: 'IGEEN' },
  { code: '4600', name: 'Opleiding en vakliteratuur', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4700', name: 'Uitbesteed werk', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4800', name: 'Afschrijvingskosten', type: 'expense', systemRole: null, defaultVatCode: null },
  { code: '4900', name: 'Overige kosten', type: 'expense', systemRole: null, defaultVatCode: 'I21' },
  { code: '4910', name: 'Betalingsverschillen', type: 'expense', systemRole: 'payment_differences', defaultVatCode: null },
  { code: '4920', name: 'Koersverschillen', type: 'expense', systemRole: 'fx_differences', defaultVatCode: null },
  { code: '4930', name: 'Afrondingsverschillen btw-aangifte', type: 'expense', systemRole: 'vat_rounding', defaultVatCode: null },
  { code: '8000', name: 'Omzet', type: 'revenue', systemRole: null, defaultVatCode: 'V21' },
  { code: '8100', name: 'Omzet EU (btw verlegd)', type: 'revenue', systemRole: null, defaultVatCode: 'VEUD' },
  { code: '8900', name: 'Overige opbrengsten', type: 'revenue', systemRole: null, defaultVatCode: 'V21' },
];

const NOTE_REVERSE = 'Btw verlegd';

/** Standard VAT codes and their rubric mapping (PLAN.md paragraph 7, docs/beslissingen.md B1-B7). */
export const STANDARD_VAT_CODES: readonly VatCodeDef[] = [
  { code: 'V21', name: 'Verkoop 21%', direction: 'sales', rateBps: 2100, mechanism: 'charged', baseRubric: '1a', vatRubric: '1a', deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'V9', name: 'Verkoop 9%', direction: 'sales', rateBps: 900, mechanism: 'charged', baseRubric: '1b', vatRubric: '1b', deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'V0', name: 'Verkoop 0% binnenland', direction: 'sales', rateBps: 0, mechanism: 'none', baseRubric: '1e', vatRubric: null, deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'VVERL', name: 'Verkoop, btw verlegd (binnenland)', direction: 'sales', rateBps: 0, mechanism: 'none', baseRubric: '1e', vatRubric: null, deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: true, invoiceNote: NOTE_REVERSE },
  { code: 'VEUD', name: 'Verkoop diensten EU, btw verlegd', direction: 'sales', rateBps: 0, mechanism: 'none', baseRubric: '3b', vatRubric: null, deductionRubric: null, periodBasis: 'delivery_date', requiresCustomerVatId: true, invoiceNote: NOTE_REVERSE },
  { code: 'VVRIJ', name: 'Verkoop vrijgesteld', direction: 'sales', rateBps: 0, mechanism: 'none', baseRubric: null, vatRubric: null, deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'VGEEN', name: 'Verkoop zonder btw', direction: 'sales', rateBps: 0, mechanism: 'none', baseRubric: null, vatRubric: null, deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'I21', name: 'Inkoop 21%', direction: 'purchase', rateBps: 2100, mechanism: 'charged', baseRubric: null, vatRubric: null, deductionRubric: '5b', periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'I9', name: 'Inkoop 9%', direction: 'purchase', rateBps: 900, mechanism: 'charged', baseRubric: null, vatRubric: null, deductionRubric: '5b', periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'IGEEN', name: 'Inkoop zonder aftrekbare btw', direction: 'purchase', rateBps: 0, mechanism: 'none', baseRubric: null, vatRubric: null, deductionRubric: null, periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'IVERL', name: 'Inkoop, btw verlegd (binnenland)', direction: 'purchase', rateBps: 2100, mechanism: 'reverse_charge', baseRubric: '2a', vatRubric: '2a', deductionRubric: '5b', periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'IEUD', name: 'Inkoop diensten EU, btw verlegd', direction: 'purchase', rateBps: 2100, mechanism: 'reverse_charge', baseRubric: '4b', vatRubric: '4b', deductionRubric: '5b', periodBasis: 'delivery_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'IEUG', name: 'Inkoop goederen EU', direction: 'purchase', rateBps: 2100, mechanism: 'reverse_charge', baseRubric: '4b', vatRubric: '4b', deductionRubric: '5b', periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
  { code: 'IBEUD', name: 'Inkoop diensten buiten EU, btw verlegd', direction: 'purchase', rateBps: 2100, mechanism: 'reverse_charge', baseRubric: '4a', vatRubric: '4a', deductionRubric: '5b', periodBasis: 'invoice_date', requiresCustomerVatId: false, invoiceNote: null },
];

export interface TestDocument {
  ref: string;
  date: string;
  kind: 'sales' | 'purchase';
  documentKind: 'invoice' | 'credit_note';
  description: string;
  lines: { accountCode: string; amountCents: number; vatCode: string }[];
}

/**
 * The fixed test administration (PLAN.md fase 2): at least one booking per VAT code, a sales and a
 * purchase credit note, a rounding case and an invoice with two rates. Credit notes are given with
 * positive amounts; the builder flips the signs. Expected outcomes are calculated by hand in tests/fixtures/verwacht.
 */
export const TEST_ADMINISTRATION_DOCUMENTS: readonly TestDocument[] = [
  { ref: 'V-01', date: '2026-01-05', kind: 'sales', documentKind: 'invoice', description: 'Advieswerk januari', lines: [{ accountCode: '8000', amountCents: 100000, vatCode: 'V21' }] },
  { ref: 'V-02', date: '2026-01-12', kind: 'sales', documentKind: 'invoice', description: 'Boeken', lines: [{ accountCode: '8000', amountCents: 20000, vatCode: 'V9' }] },
  { ref: 'V-03', date: '2026-01-19', kind: 'sales', documentKind: 'invoice', description: 'Levering 0%', lines: [{ accountCode: '8000', amountCents: 5000, vatCode: 'V0' }] },
  { ref: 'V-04', date: '2026-01-26', kind: 'sales', documentKind: 'invoice', description: 'Onderaanneming, btw verlegd', lines: [{ accountCode: '8000', amountCents: 30000, vatCode: 'VVERL' }] },
  { ref: 'V-05', date: '2026-02-02', kind: 'sales', documentKind: 'invoice', description: 'Dienst aan EU-klant', lines: [{ accountCode: '8100', amountCents: 40000, vatCode: 'VEUD' }] },
  { ref: 'V-06', date: '2026-02-09', kind: 'sales', documentKind: 'invoice', description: 'Vrijgestelde dienst', lines: [{ accountCode: '8000', amountCents: 6000, vatCode: 'VVRIJ' }] },
  { ref: 'V-07', date: '2026-02-16', kind: 'sales', documentKind: 'invoice', description: 'Verkoop zonder btw', lines: [{ accountCode: '8000', amountCents: 7000, vatCode: 'VGEEN' }] },
  { ref: 'V-08', date: '2026-02-23', kind: 'sales', documentKind: 'credit_note', description: 'Creditfactuur deel V-01', lines: [{ accountCode: '8000', amountCents: 10000, vatCode: 'V21' }] },
  { ref: 'V-09', date: '2026-03-02', kind: 'sales', documentKind: 'invoice', description: 'Afrondingsgeval', lines: [{ accountCode: '8000', amountCents: 1250, vatCode: 'V21' }] },
  {
    ref: 'V-10',
    date: '2026-03-09',
    kind: 'sales',
    documentKind: 'invoice',
    description: 'Twee tarieven op een factuur',
    lines: [
      { accountCode: '8000', amountCents: 250, vatCode: 'V21' },
      { accountCode: '8000', amountCents: 250, vatCode: 'V21' },
      { accountCode: '8000', amountCents: 250, vatCode: 'V21' },
      { accountCode: '8000', amountCents: 1150, vatCode: 'V9' },
    ],
  },
  { ref: 'I-01', date: '2026-01-07', kind: 'purchase', documentKind: 'invoice', description: 'Software 21%', lines: [{ accountCode: '4210', amountCents: 5000, vatCode: 'I21' }] },
  { ref: 'I-02', date: '2026-01-14', kind: 'purchase', documentKind: 'invoice', description: 'Vakboek 9%', lines: [{ accountCode: '4600', amountCents: 2000, vatCode: 'I9' }] },
  { ref: 'I-03', date: '2026-01-21', kind: 'purchase', documentKind: 'invoice', description: 'Bankkosten', lines: [{ accountCode: '4520', amountCents: 1500, vatCode: 'IGEEN' }] },
  { ref: 'I-04', date: '2026-01-28', kind: 'purchase', documentKind: 'invoice', description: 'Onderaannemer, btw verlegd', lines: [{ accountCode: '4700', amountCents: 10000, vatCode: 'IVERL' }] },
  { ref: 'I-05', date: '2026-02-04', kind: 'purchase', documentKind: 'invoice', description: 'SaaS uit Ierland', lines: [{ accountCode: '4210', amountCents: 8000, vatCode: 'IEUD' }] },
  { ref: 'I-06', date: '2026-02-11', kind: 'purchase', documentKind: 'invoice', description: 'Toetsenbord uit Duitsland', lines: [{ accountCode: '4240', amountCents: 4000, vatCode: 'IEUG' }] },
  { ref: 'I-07', date: '2026-02-18', kind: 'purchase', documentKind: 'invoice', description: 'Hosting uit de VS', lines: [{ accountCode: '4220', amountCents: 2500, vatCode: 'IBEUD' }] },
  { ref: 'I-08', date: '2026-03-11', kind: 'purchase', documentKind: 'credit_note', description: 'Creditnota SaaS uit Ierland', lines: [{ accountCode: '4210', amountCents: 1000, vatCode: 'IEUD' }] },
];
