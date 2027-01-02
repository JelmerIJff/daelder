import { type Rubric, type VatCodeDef, type VatComponent, HIGH_RATE_BPS, LOW_RATE_BPS, formatRate, isReverseCharged, isReverseChargedSale } from './vat';

const SALES_BASE = new Set<Rubric>(['1a', '1b', '1c', '1d', '1e', '3a', '3b', '3c']);
const SALES_VAT = new Set<Rubric>(['1a', '1b', '1c', '1d']);
const REVERSE = new Set<Rubric>(['2a', '4a', '4b']);

export type VatCodeError =
  | 'rate_out_of_range'
  | 'charged_needs_rate'
  | 'sales_has_deduction'
  | 'sales_base_rubric'
  | 'sales_charged_needs_matching_vat_rubric'
  | 'sales_vat_rubric_without_charge'
  | 'sales_reverse_charge'
  | 'purchase_charged_needs_only_5b'
  | 'purchase_reverse_needs_matching_rubrics'
  | 'purchase_none_has_rubrics'
  | 'deduction_rubric_must_be_5b'
  | 'sales_3b_needs_customer_vat_id'
  | 'sales_reverse_charge_needs_note';

/**
 * A VAT code's mapping must be consistent with its direction and mechanism (PLAN.md 7), otherwise
 * the generated entries land in the wrong rubric. The database enforces the same rules. What reverse charge needs on the
 * invoice (B235) is only checked here: codes from before that rule stay, and making an invoice final refuses them.
 */
export function validateVatCodeDef(def: Pick<VatCodeDef, 'direction' | 'rateBps' | 'mechanism' | 'baseRubric' | 'vatRubric' | 'deductionRubric' | 'requiresCustomerVatId' | 'invoiceNote'>): VatCodeError[] {
  const e: VatCodeError[] = [];
  if (!Number.isSafeInteger(def.rateBps) || def.rateBps < 0 || def.rateBps > 10000) e.push('rate_out_of_range');
  if (def.mechanism === 'charged' && def.rateBps <= 0) e.push('charged_needs_rate');
  if (def.deductionRubric !== null && def.deductionRubric !== '5b') e.push('deduction_rubric_must_be_5b');
  if (def.direction === 'sales') {
    if (def.deductionRubric !== null) e.push('sales_has_deduction');
    if (def.baseRubric !== null && !SALES_BASE.has(def.baseRubric)) e.push('sales_base_rubric');
    if (def.mechanism === 'reverse_charge') e.push('sales_reverse_charge');
    if (def.mechanism === 'charged' && !(def.vatRubric !== null && SALES_VAT.has(def.vatRubric) && def.baseRubric === def.vatRubric)) {
      e.push('sales_charged_needs_matching_vat_rubric');
    }
    if (def.mechanism === 'none' && def.vatRubric !== null) e.push('sales_vat_rubric_without_charge');
    if (def.baseRubric === '3b' && !def.requiresCustomerVatId) e.push('sales_3b_needs_customer_vat_id');
    if (isReverseChargedSale(def) && !isReverseCharged(def.invoiceNote)) e.push('sales_reverse_charge_needs_note');
  } else {
    if (def.mechanism === 'charged' && !(def.baseRubric === null && def.vatRubric === null && def.deductionRubric === '5b')) e.push('purchase_charged_needs_only_5b');
    if (def.mechanism === 'reverse_charge' && !(def.baseRubric !== null && REVERSE.has(def.baseRubric) && def.vatRubric === def.baseRubric && def.deductionRubric === '5b')) {
      e.push('purchase_reverse_needs_matching_rubrics');
    }
    if (def.mechanism === 'none' && (def.baseRubric !== null || def.vatRubric !== null || def.deductionRubric !== null)) e.push('purchase_none_has_rubrics');
  }
  return e;
}

/**
 * What to say about a sales code in rubric 1a or 1b whose rate does not belong there (B299), or null. 1a is for the high
 * rate and 1b for the low one; any other rate belongs in 1c, which the app does not support (B1). A warning: the code can
 * be saved.
 */
export function vatRubricWarning(def: Pick<VatCodeDef, 'direction' | 'mechanism' | 'rateBps' | 'baseRubric'>): string | null {
  const { rateBps, baseRubric } = def;
  if (def.direction !== 'sales' || def.mechanism !== 'charged' || (baseRubric !== '1a' && baseRubric !== '1b') || rateBps <= 0 || rateBps > 10000) return null;
  const rubricOfRate = rateBps === HIGH_RATE_BPS ? '1a' : rateBps === LOW_RATE_BPS ? '1b' : '1c';
  if (baseRubric === rubricOfRate) return null;
  if (rubricOfRate === '1c') return `Een ander tarief dan 21% of 9% hoort in rubriek 1c van de aangifte. Die rubriek kent Daelder niet: de omzet komt in rubriek ${baseRubric}.`;
  return `Rubriek 1a is voor het hoge tarief (21%) en rubriek 1b voor het lage tarief (9%). Deze code zet ${formatRate(rateBps)}% in rubriek ${baseRubric}.`;
}

const LEGAL_REASONS: Partial<Record<VatCodeError, string>> = {
  sales_3b_needs_customer_vat_id: 'Een verkoopcode in rubriek 3b moet het btw-id van de klant verplicht stellen. De wet vraagt dat btw-id op de factuur, en het hoort in de ICP-opgave.',
  sales_reverse_charge_needs_note: 'Bij deze btw-code is de btw verlegd. De wet vraagt dan de woorden "btw verlegd" op de factuur, dus de tekst van de code moet dat zeggen. Je mag hem anders formuleren, maar niet leegmaken.',
};

/** What to tell the user: what the law asks says so itself, `mappingText` is for the other rules. */
export function vatCodeErrorText(errors: readonly VatCodeError[], mappingText: string): string {
  return [...new Set(errors.map((e) => LEGAL_REASONS[e] ?? mappingText))].join(' ');
}

/** Whether a journal line's rubric and component belong to the mapping of its VAT code. */
export function isRubricAllowed(def: Pick<VatCodeDef, 'baseRubric' | 'vatRubric' | 'deductionRubric'>, rubric: Rubric, component: VatComponent): boolean {
  if (component === 'base') return def.baseRubric === rubric;
  return def.vatRubric === rubric || def.deductionRubric === rubric;
}
