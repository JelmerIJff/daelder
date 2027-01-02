import { directCodeRefusal } from './bank-booking';
import { type RuleDirection } from './booking-rules';
import { type AccountType } from './ledger-chart';
import { type VatDirection } from './vat';
import { belongsInVatReturn, codeWithoutVat } from './vat-period';

/** What both a VatCode of the services and a VatCodeDef with its id and archived have. */
type ChoosableCode = Parameters<typeof belongsInVatReturn>[0] & { id: string; archived: boolean };

const STANDARD_SALES_CODE = 'V21';

/** The ids of the codes that can come with a sales line. */
export interface SalesCodeDefaults {
  product?: string | null;
  contact?: string | null;
  /** Of the revenue account of the line. */
  account?: string | null;
}

/**
 * The code for a sales line that has none (B297): of the product, else of the contact, else of the revenue account, else
 * V21. Each counts only when it is a sales code that can be chosen: not archived, and with VAT only when `takesVat` says
 * that the draft has VAT for a return with it (B270). Null when nothing is left: then the line asks for a code. A draft
 * that takes no VAT at all gets the code without VAT.
 */
export function defaultSalesCode<T extends ChoosableCode>(codes: readonly T[], defaults: SalesCodeDefaults, takesVat: (code: T) => boolean): T | null {
  const sales = codes.filter((c) => c.direction === 'sales' && !c.archived);
  const fits = (c: T) => !belongsInVatReturn(c) || takesVat(c);
  const candidates = [defaults.product, defaults.contact, defaults.account].map((id) => sales.find((c) => c.id === id));
  const found = [...candidates, sales.find((c) => c.code === STANDARD_SALES_CODE)].find((c) => c !== undefined && fits(c));
  if (found) return found;
  const withVat = codes.filter((c) => c.direction === 'sales' && belongsInVatReturn(c));
  return withVat.some(takesVat) ? null : codeWithoutVat(sales, 'sales');
}

/** What a draft says about each product whose VAT code is archived, when its line has another code or none (B298). */
export function archivedProductCodeNotices(lines: readonly { product: { name: string; vatCodeId: string } | null; /** Empty when the line has none yet. */ vatCodeId: string }[], codes: readonly { id: string; code: string; archived: boolean }[]): string[] {
  const byId = new Map(codes.map((c) => [c.id, c]));
  const notices = lines.flatMap(({ product, vatCodeId }) => {
    const own = product && byId.get(product.vatCodeId);
    if (!own?.archived || own.id === vatCodeId) return [];
    const now = byId.get(vatCodeId);
    return [`De btw-code ${own.code} van ${product!.name} is gearchiveerd. ${now ? `Op de regel staat nu ${now.code}.` : 'Kies een btw-code op de regel.'}`];
  });
  return [...new Set(notices)];
}

/** The VAT field of a direct booking at the bank. */
export interface DirectVat {
  /** Empty: without VAT. Null: nothing is chosen yet, so it cannot be booked. */
  vatCodeId: string | null;
  /** The archived code that was left out, and what it came from. */
  archived: { code: string; from: 'rule' | 'account' } | null;
  /** The id of the default code of the account that was left out, because it is refused in a direct booking (B245). */
  refusedOfAccount?: string;
}

interface DirectCode {
  id: string;
  code: string;
  direction: string;
  archived: boolean;
}

/** A direct booking without VAT, as the form starts. */
export const WITHOUT_VAT: DirectVat = { vatCodeId: '', archived: null };

function directVatOf(vatCodeId: string | null, from: 'rule' | 'account', codes: readonly DirectCode[], direction: VatDirection): DirectVat {
  const code = codes.find((c) => c.id === vatCodeId && c.direction === direction);
  if (!code) return WITHOUT_VAT;
  return code.archived ? { vatCodeId: null, archived: { code: code.code, from } } : { vatCodeId: code.id, archived: null };
}

/**
 * The VAT field when the proposal of a booking rule is opened in the form (B298). A code of the rule that cannot be chosen
 * there, because it is archived or refused (B245), asks for a choice, so that the booking does not lose its VAT unnoticed.
 * `codes`: the ones to choose from and the archived ones. `direction`: of the ones to choose from.
 */
export function directVatOfRule(vatCodeId: string | null, codes: readonly DirectCode[], direction: VatDirection): DirectVat {
  const vat = directVatOf(vatCodeId, 'rule', codes, direction);
  return vatCodeId !== null && vat.vatCodeId === '' ? { vatCodeId: null, archived: null } : vat;
}

/** The codes that fit a ledger account in a direct booking; null when it takes no VAT code. */
export const accountVatDirection = (type: AccountType | undefined): VatDirection | null => (type === 'revenue' ? 'sales' : type === 'expense' || type === 'asset' ? 'purchase' : null);

/**
 * The VAT field when another ledger account is chosen (B298): the default code of the account, and a choice to make when
 * that one is archived, or refused in a direct booking (B245) and so not in `codes`. An account that brings no code does
 * not answer the question about the code of a rule. `direction`: null when the account takes no VAT code; then there is
 * nothing to ask.
 */
export function directVatOfAccount(before: DirectVat, defaultVatCodeId: string | null, codes: readonly DirectCode[], direction: VatDirection | null): DirectVat {
  if (direction === null) return WITHOUT_VAT;
  if (defaultVatCodeId !== null && !codes.some((c) => c.id === defaultVatCodeId)) return { vatCodeId: null, archived: null, refusedOfAccount: defaultVatCodeId };
  const vat = directVatOf(defaultVatCodeId, 'account', codes, direction);
  const ofRule = before.vatCodeId === null && before.archived?.from !== 'account' && before.refusedOfAccount === undefined;
  return vat.vatCodeId === '' && ofRule ? before : vat;
}

/** What the form says under a VAT field that waits for a choice. */
export const archivedDirectVatText = ({ code, from }: NonNullable<DirectVat['archived']>): string =>
  `Btw-code ${code} van ${from === 'rule' ? 'deze boekingsregel' : 'deze rekening'} is gearchiveerd. Kies een btw-code.`;

/** A code that is refused in a direct booking, as the form knows it to say why. */
export type RefusedDirectCode = Parameters<typeof directCodeRefusal>[0] & { id: string };

/** What the form says under the VAT field while it waits for a choice; undefined when there is nothing to say. `money`: the direction of the transaction. */
export function directVatNote({ archived, refusedOfAccount }: DirectVat, refused: readonly RefusedDirectCode[], money: RuleDirection): string | undefined {
  if (archived) return archivedDirectVatText(archived);
  const code = refused.find((c) => c.id === refusedOfAccount);
  return (code && directCodeRefusal(code, money)) ?? undefined;
}

/** Why the proposal of a booking rule with an archived code cannot be booked (B298). */
export const archivedRuleCodeText = (ruleName: string, code: string): string =>
  `Boekingsregel "${ruleName}" gebruikt btw-code ${code}, en die is gearchiveerd. Kies bij de boekingsregel een andere btw-code.`;
