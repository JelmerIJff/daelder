import { type Cents, assertCents, divRoundHalfAwayFromZero } from './money';

export const RUBRICS = ['1a', '1b', '1c', '1d', '1e', '2a', '3a', '3b', '3c', '4a', '4b', '5b'] as const;
export type Rubric = (typeof RUBRICS)[number];

/** What the base of a rubric is, in Dutch: what was bought for reverse charge and purchases from abroad, and otherwise what was sold. */
export const rubricBaseWord = (rubric: Rubric): 'inkoop' | 'omzet' => (rubric === '2a' || rubric === '4a' || rubric === '4b' ? 'inkoop' : 'omzet');

export type VatMechanism = 'charged' | 'reverse_charge' | 'none';
export type VatDirection = 'sales' | 'purchase';
export type VatComponent = 'base' | 'vat';

export interface VatCodeDef {
  code: string;
  name: string;
  direction: VatDirection;
  rateBps: number;
  mechanism: VatMechanism;
  baseRubric: Rubric | null;
  vatRubric: Rubric | null;
  deductionRubric: Rubric | null;
  periodBasis: 'invoice_date' | 'delivery_date';
  requiresCustomerVatId: boolean;
  invoiceNote: string | null;
}

/** The Dutch rates: high and low. */
export const HIGH_RATE_BPS = 2100;
export const LOW_RATE_BPS = 900;

/** 550 -> "5,5" */
export function formatRate(bps: number): string {
  const digits = String(bps).padStart(3, '0');
  const decimals = digits.slice(-2).replace(/0+$/, '');
  return `${digits.slice(0, -2)}${decimals && `,${decimals}`}`;
}

/** Whether the text of a VAT code says that the VAT is reverse charged. A code of the user can say something else, such as an exemption. */
export const isReverseCharged = (note: string | null | undefined): boolean => /verlegd|reverse charge|steuerschuldnerschaft|autoliquidation/i.test(note ?? '');

/** A sale on which the customer pays the VAT: 3b, and 1e when the code asks for the customer's VAT id (B234). */
export const isReverseChargedSale = (def: Pick<VatCodeDef, 'direction' | 'baseRubric' | 'requiresCustomerVatId'>): boolean =>
  def.direction === 'sales' && (def.baseRubric === '3b' || (def.baseRubric === '1e' && def.requiresCustomerVatId));

/** Whether a sale with this code needs the customer's VAT id: a code with the mark, and always rubric 3b, which the ICP return lists per VAT id (B245). */
export const needsCustomerVatId = (def: Pick<VatCodeDef, 'direction' | 'baseRubric' | 'requiresCustomerVatId'>): boolean =>
  def.direction === 'sales' && (def.requiresCustomerVatId || def.baseRubric === '3b');

/** Whether a sale is taxed at a rate, the zero rate included. Reverse charge, an exemption and no VAT have none (B235). */
export const saleHasRate = (def: Pick<VatCodeDef, 'direction' | 'mechanism' | 'baseRubric' | 'requiresCustomerVatId'>): boolean =>
  def.mechanism === 'charged' || (def.baseRubric === '1e' && !isReverseChargedSale(def));

/** VAT on a base amount: rate in basis points, rounded half away from zero (B8). */
export function vatOnBase(baseCents: Cents, rateBps: number): Cents {
  assertCents(baseCents, 'base');
  if (!Number.isSafeInteger(rateBps) || rateBps < 0) throw new Error('rateBps must be a non-negative integer');
  const v = Number(divRoundHalfAwayFromZero(BigInt(baseCents) * BigInt(rateBps), 10000n));
  return v === 0 ? 0 : v;
}

/** Splits a gross amount (incl. VAT) into base and VAT. VAT = gross * rate / (1 + rate), rounded. */
export function vatFromGross(grossCents: Cents, rateBps: number): { baseCents: Cents; vatCents: Cents } {
  assertCents(grossCents, 'gross');
  if (!Number.isSafeInteger(rateBps) || rateBps < 0) throw new Error('rateBps must be a non-negative integer');
  const vat = Number(divRoundHalfAwayFromZero(BigInt(grossCents) * BigInt(rateBps), 10000n + BigInt(rateBps)));
  const vatCents = vat === 0 ? 0 : vat;
  return { baseCents: grossCents - vatCents, vatCents };
}

export interface VatTotal {
  vatCode: string;
  baseCents: Cents;
  /** VAT computed over the base: charged on the document, or self-assessed for reverse charge. */
  vatCents: Cents;
  /** VAT that appears on the document and in its total (0 for reverse charge and none). */
  chargedVatCents: Cents;
}

/**
 * VAT totals for one document: per VAT code, the base is summed first and VAT is rounded once
 * (per invoice per code, never per line: B8).
 */
export function documentVatTotals(
  lines: readonly { amountCents: Cents; vatCode: string }[],
  codes: ReadonlyMap<string, VatCodeDef>,
): VatTotal[] {
  const order: string[] = [];
  const bases = new Map<string, bigint>();
  for (const line of lines) {
    assertCents(line.amountCents);
    if (!codes.has(line.vatCode)) throw new Error(`Unknown VAT code ${line.vatCode}`);
    if (!bases.has(line.vatCode)) {
      order.push(line.vatCode);
      bases.set(line.vatCode, 0n);
    }
    bases.set(line.vatCode, (bases.get(line.vatCode) ?? 0n) + BigInt(line.amountCents));
  }
  return order.map((code) => {
    const def = codes.get(code)!;
    const baseCents = Number(bases.get(code) ?? 0n);
    const vatCents = def.mechanism === 'none' ? 0 : vatOnBase(baseCents, def.rateBps);
    return {
      vatCode: code,
      baseCents,
      vatCents,
      chargedVatCents: def.mechanism === 'charged' ? vatCents : 0,
    };
  });
}

export function vatCodeMap(codes: readonly VatCodeDef[]): Map<string, VatCodeDef> {
  return new Map(codes.map((c) => [c.code, c]));
}
