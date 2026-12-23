import { type Rubric, type VatCodeDef, type VatComponent } from './vat';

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
  | 'deduction_rubric_must_be_5b';

/**
 * A VAT code's mapping must be consistent with its direction and mechanism (PLAN.md 7), otherwise
 * the generated entries land in the wrong rubric. The database enforces the same rules.
 */
export function validateVatCodeDef(def: Pick<VatCodeDef, 'direction' | 'rateBps' | 'mechanism' | 'baseRubric' | 'vatRubric' | 'deductionRubric'>): VatCodeError[] {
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
  } else {
    if (def.mechanism === 'charged' && !(def.baseRubric === null && def.vatRubric === null && def.deductionRubric === '5b')) e.push('purchase_charged_needs_only_5b');
    if (def.mechanism === 'reverse_charge' && !(def.baseRubric !== null && REVERSE.has(def.baseRubric) && def.vatRubric === def.baseRubric && def.deductionRubric === '5b')) {
      e.push('purchase_reverse_needs_matching_rubrics');
    }
    if (def.mechanism === 'none' && (def.baseRubric !== null || def.vatRubric !== null || def.deductionRubric !== null)) e.push('purchase_none_has_rubrics');
  }
  return e;
}

/** Whether a journal line's rubric and component belong to the mapping of its VAT code. */
export function isRubricAllowed(def: Pick<VatCodeDef, 'baseRubric' | 'vatRubric' | 'deductionRubric'>, rubric: Rubric, component: VatComponent): boolean {
  if (component === 'base') return def.baseRubric === rubric;
  return def.vatRubric === rubric || def.deductionRubric === rubric;
}
