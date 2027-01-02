import { type JournalLineDraft, assertValidJournalLines, mergeLines } from './journal';
import { type RuleDirection } from './booking-rules';
import { type Cents, assertCents, formatEuro, sumCents } from './money';
import { countsOnDeliveryDate, countsOnImportDay } from './purchase';
import { bankDirectLines, buildBankDirectEntry, buildPrivateBankEntry, buildSettlementEntry } from './postings';
import { quarterOf } from './reports';
import { formatDateNl, quarterName } from './sales-invoice';
import { type VatCodeDef, needsCustomerVatId } from './vat';
import { type VatSetting, vatPeriodOn } from './vat-period';

/**
 * Booking a bank transaction (PLAN.md fase 5): against one or more open invoices or purchase
 * documents (with an optional payment difference), directly on an account with a VAT code, split over
 * several accounts (B283), private, between own accounts, or as VAT payment. Every booking is one balanced journal entry whose bank
 * line equals the transaction amount.
 */

export class BankBookingError extends Error {}

/** `keep_credit` is only for a payment that is too high: the surplus stays as a credit on a document (B284). */
export const DIFFERENCE_HANDLINGS = ['leave_open', 'keep_credit', 'payment_difference', 'fx_difference'] as const;
export type DifferenceHandling = (typeof DIFFERENCE_HANDLINGS)[number];

export interface ItemToSettle {
  key: string;
  /** What a refusal calls it, such as "verkoopfactuur 2026-0001". */
  label?: string;
  /** Open amount in the direction of the bank: positive is to be received, negative to be paid. */
  openCents: Cents;
  /** The total of the document in the same direction. With the other sign than what is open there is a credit on it. */
  totalCents: Cents;
  date: string;
  number: string | null;
}

/** Negative when `a` comes before `b`: by date, then number. The key keeps two that are equal in the same order always. */
const byDateAndNumber = (a: ItemToSettle, b: ItemToSettle) =>
  a.date.localeCompare(b.date) || (a.number ?? '').localeCompare(b.number ?? '', 'nl', { numeric: true }) || (a.key < b.key ? -1 : 1);

/**
 * The document that gets the credit of a payment that is too high (B284), whatever the order of the items. Only one whose
 * own total goes the way of the payment: a payment back of more than the credit is no new credit. First one that has a
 * credit already, then one on which nothing is open, then the latest. Undefined when not more is paid than is open, or
 * when what is open goes the other way and no credit or paid document explains the payment.
 */
export function creditItem<I extends ItemToSettle>(amountCents: Cents, items: readonly I[]): I | undefined {
  const sign = Math.sign(amountCents);
  const total = items.reduce((a, i) => a + i.openCents, 0);
  if (Math.sign(amountCents - total) !== sign) return undefined;
  const latestFirst = items.filter((i) => Math.sign(i.totalCents) === sign).sort((a, b) => byDateAndNumber(b, a));
  const keeper = latestFirst.find((i) => Math.sign(i.openCents) === -sign) ?? latestFirst.find((i) => i.openCents === 0) ?? latestFirst[0];
  return keeper && (Math.sign(total) === sign || Math.sign(keeper.openCents) !== sign) ? keeper : undefined;
}

/** What can be done with the difference between a payment and what is open on these items; `allocatePayment` refuses the rest. */
export function differenceHandlingsFor(amountCents: Cents, items: readonly ItemToSettle[]): DifferenceHandling[] {
  const total = items.reduce((a, i) => a + i.openCents, 0);
  if (amountCents === total) return [];
  const keeper = creditItem(amountCents, items);
  if (keeper && (Math.sign(total) !== Math.sign(amountCents) || items.some((i) => i.openCents === 0))) return ['keep_credit'];
  const stays: DifferenceHandling[] = keeper ? ['keep_credit'] : Math.abs(amountCents) < Math.abs(total) ? ['leave_open'] : [];
  return [...stays, 'payment_difference', 'fx_difference'];
}

export interface PaymentAllocation {
  allocations: { key: string; amountCents: Cents }[];
  /** To write off. */
  differenceCents: Cents;
  /** With `keep_credit`: the surplus, which is part of the allocation of this item. */
  credit: { key: string; amountCents: Cents } | null;
}

/**
 * Spreads a payment over open items, in the given order. Items in the other direction (a credit note
 * between invoices) are settled in full first. When less is paid, the last items stay (partly) open,
 * unless the difference is written off; when more is paid, the difference must be written off or kept as
 * a credit on the item that `creditItem` gives.
 * Returns the allocations (same sign convention as the items) and the difference to write off, with
 * allocations plus difference equal to the amount.
 */
export function allocatePayment(amountCents: Cents, items: readonly ItemToSettle[], handling: DifferenceHandling): PaymentAllocation {
  assertCents(amountCents);
  if (amountCents === 0) throw new BankBookingError('Een transactie van 0 kan niet worden gekoppeld.');
  if (items.length === 0) throw new BankBookingError('Kies minstens één factuur of bon.');
  const keys = new Set<string>();
  for (const i of items) {
    assertCents(i.openCents);
    if (keys.has(i.key)) throw new BankBookingError('Dezelfde factuur of bon is twee keer gekozen.');
    keys.add(i.key);
  }
  const sign = Math.sign(amountCents);
  const total = items.reduce((a, i) => a + i.openCents, 0);
  const target = creditItem(amountCents, items);
  const keeper = handling === 'keep_credit' ? target : undefined;
  // A document with nothing open is only there to take the credit.
  const empty = items.find((i) => i.openCents === 0 && i !== target) ?? items.find((i) => i.openCents === 0 && i !== keeper);
  if (empty) {
    throw new BankBookingError(`Op ${empty.label ?? 'een gekozen factuur of bon'} staat niets open. ${empty === target ? 'Is er dubbel betaald, laat het bedrag dan staan als tegoed.' : 'Dat stuk kan niet mee in deze boeking.'}`);
  }
  if (Math.sign(total) !== sign && !keeper) {
    throw new BankBookingError(sign > 0 ? 'Een ontvangst kan alleen facturen in die richting betalen (te ontvangen bedragen).' : 'Een betaling kan alleen stukken in die richting betalen (te betalen bedragen).');
  }
  const surplus = amountCents - total;
  if ((handling === 'keep_credit' || handling === 'leave_open') && Math.sign(surplus) === sign && !target) {
    throw new BankBookingError(
      `Er staat een tegoed van ${items.length > 1 ? 'samen ' : ''}${formatEuro(Math.abs(total))}, en er is ${formatEuro(Math.abs(amountCents))} terugbetaald. ` +
        `Boek de rest van ${formatEuro(Math.abs(surplus))} als betalingsverschil. Hoort die op een andere rekening, zet haar daar dan heen met een memoriaalboeking.`,
    );
  }
  if (handling === 'keep_credit' && surplus !== 0) {
    if (!keeper) throw new BankBookingError('Er is niet meer betaald dan er openstaat, dus er blijft geen tegoed over. Laat het restant open of boek het verschil als betalingsverschil.');
    return {
      allocations: items.map((i) => ({ key: i.key, amountCents: i === keeper ? sumCents([i.openCents, surplus]) : i.openCents })).filter((a) => a.amountCents !== 0),
      differenceCents: 0,
      credit: { key: keeper.key, amountCents: surplus },
    };
  }
  if (handling !== 'leave_open' || surplus === 0) {
    return { allocations: items.map((i) => ({ key: i.key, amountCents: i.openCents })), differenceCents: surplus, credit: null };
  }
  if (Math.abs(amountCents) > Math.abs(total)) {
    throw new BankBookingError('Er is meer betaald dan er openstaat. Laat het verschil staan als tegoed, boek het als betalingsverschil of kies meer facturen.');
  }
  // Partial payment: opposite items first in full, then the others in order until the amount is used.
  const allocations = new Map<string, Cents>();
  let left = amountCents;
  for (const i of items) {
    if (Math.sign(i.openCents) !== sign) {
      allocations.set(i.key, i.openCents);
      left -= i.openCents;
    }
  }
  for (const i of items) {
    if (Math.sign(i.openCents) !== sign) continue;
    const part = sign > 0 ? Math.min(i.openCents, left) : Math.max(i.openCents, left);
    if (part !== 0) allocations.set(i.key, part);
    left -= part;
  }
  return { allocations: items.flatMap((i) => (allocations.has(i.key) ? [{ key: i.key, amountCents: allocations.get(i.key)! }] : [])), differenceCents: 0, credit: null };
}

export interface BankBookingAccounts {
  vatPayable: string;
  vatReceivable: string;
  vatSettlement: string;
  /** Empty when the booking is not private: not every legal form has these accounts. */
  privateDeposits?: string;
  privateWithdrawals?: string;
  transfers: string;
}

export type BankBookingSpec =
  | { type: 'match'; allocations: readonly { key: string; accountId: string; amountCents: Cents }[]; difference?: { accountId: string; amountCents: Cents } }
  | { type: 'direct'; accountId: string; vatCode: string | null }
  | { type: 'split'; lines: readonly SplitLine[] }
  | { type: 'private' }
  /** Paying back what a person paid in advance (B147); openCents is what is still owed from the day of the payment on, positive. */
  | { type: 'repay_advance'; accountId: string; openCents: Cents }
  | { type: 'transfer' }
  | { type: 'vat_payment' };

/** Part of a split booking: positive in the direction of the transaction, negative against it (the costs in a payout). */
export interface SplitLine {
  accountId: string;
  vatCode: string | null;
  amountCents: Cents;
  description?: string | null;
}

export const MIN_SPLIT_LINES = 2;
export const MAX_SPLIT_LINES = 20;

/** What is still to be divided over the lines of a split booking; negative when they come to too much. */
export function splitRest(amountCents: Cents, lineAmounts: readonly Cents[]): Cents {
  return sumCents([Math.abs(amountCents), -sumCents(lineAmounts)]);
}

function checkSplit(amountCents: Cents, lines: readonly SplitLine[]): void {
  if (lines.length < MIN_SPLIT_LINES || lines.length > MAX_SPLIT_LINES) throw new BankBookingError(`Verdeel de transactie over minstens ${MIN_SPLIT_LINES} en hooguit ${MAX_SPLIT_LINES} regels.`);
  if (lines.some((l) => l.amountCents === 0)) throw new BankBookingError('Een regel van EUR 0,00 kan niet worden geboekt.');
  const rest = splitRest(amountCents, lines.map((l) => l.amountCents));
  if (rest !== 0) throw new BankBookingError(`De regels moeten samen ${formatEuro(Math.abs(amountCents))} zijn. ${rest > 0 ? `Er is nog ${formatEuro(rest)} te verdelen.` : `Er is ${formatEuro(-rest)} te veel verdeeld.`}`);
}

export type BankLine = JournalLineDraft & { itemKey?: string };

export function buildBankBookingEntry(input: {
  amountCents: Cents;
  bankAccountId: string;
  booking: BankBookingSpec;
  codes: ReadonlyMap<string, VatCodeDef>;
  accounts: BankBookingAccounts;
}): BankLine[] {
  const { amountCents, bankAccountId, booking, accounts } = input;
  assertCents(amountCents);
  if (amountCents === 0) throw new BankBookingError('Een transactie van 0 kan niet worden geboekt.');
  switch (booking.type) {
    case 'match': {
      // One line per item, never merged: each line carries its own open-item reference.
      const lines: BankLine[] = [{ accountId: bankAccountId, amountCents }];
      for (const a of booking.allocations) {
        assertCents(a.amountCents);
        if (a.amountCents !== 0) lines.push({ accountId: a.accountId, amountCents: -a.amountCents, itemKey: a.key });
      }
      if (booking.difference && booking.difference.amountCents !== 0) lines.push({ accountId: booking.difference.accountId, amountCents: -booking.difference.amountCents });
      const sum = lines.reduce((s, l) => s + l.amountCents, 0);
      if (sum !== 0) throw new BankBookingError('De gekoppelde bedragen en het verschil tellen niet op tot het bedrag van de transactie.');
      assertValidJournalLines(lines);
      return lines;
    }
    case 'direct': {
      if (!booking.vatCode) return buildSettlementEntry({ amountCents, bankAccountId, counterAccountId: booking.accountId });
      if (!input.codes.has(booking.vatCode)) throw new BankBookingError(`Onbekende btw-code ${booking.vatCode}.`);
      return mergeLines(buildBankDirectEntry({ grossCents: amountCents, bankAccountId, accountId: booking.accountId, vatCode: booking.vatCode, codes: input.codes, accounts }));
    }
    case 'split': {
      // Each line as a direct booking of its own amount, and never merged with another one: one bank line for all.
      checkSplit(amountCents, booking.lines);
      const lines: BankLine[] = [{ accountId: bankAccountId, amountCents }];
      for (const l of booking.lines) {
        const grossCents = amountCents < 0 ? -l.amountCents : l.amountCents;
        if (l.vatCode && !input.codes.has(l.vatCode)) throw new BankBookingError(`Onbekende btw-code ${l.vatCode}.`);
        const own = l.vatCode ? mergeLines(bankDirectLines({ grossCents, accountId: l.accountId, vatCode: l.vatCode, codes: input.codes, accounts })) : [{ accountId: l.accountId, amountCents: -grossCents }];
        lines.push(...own.map((x) => (l.description ? { ...x, description: l.description } : x)));
      }
      assertValidJournalLines(lines);
      return lines;
    }
    case 'private': {
      const { privateDeposits, privateWithdrawals } = accounts;
      if (!privateDeposits || !privateWithdrawals) throw new BankBookingError('Er zijn geen rekeningen voor een privéboeking.');
      return buildPrivateBankEntry({ amountCents, bankAccountId, accounts: { privateDeposits, privateWithdrawals } });
    }
    case 'repay_advance': {
      assertCents(booking.openCents);
      if (amountCents > 0) throw new BankBookingError('Terugbetalen kan alleen met een betaling, niet met een ontvangst.');
      if (booking.openCents <= 0) throw new BankBookingError('Op of na de datum van deze betaling staat er voor deze persoon niets meer open. Is de bon later gedateerd, zet de voorgeschoten bon dan op een eerdere datum.');
      if (-amountCents > booking.openCents) throw new BankBookingError(`Dit is meer dan er aan deze persoon nog terug te betalen is (${formatEuro(booking.openCents)}).`);
      return buildSettlementEntry({ amountCents, bankAccountId, counterAccountId: booking.accountId });
    }
    case 'transfer':
      return buildSettlementEntry({ amountCents, bankAccountId, counterAccountId: accounts.transfers });
    case 'vat_payment':
      return buildSettlementEntry({ amountCents, bankAccountId, counterAccountId: accounts.vatSettlement });
  }
}

export interface BankBookingWarning {
  code: 'vat_without_document' | 'revenue_without_invoice' | 'sales_underpaid' | 'sales_overpaid' | 'purchase_underpaid' | 'sales_credit' | 'purchase_credit' | 'payment_before_invoice';
  message: string;
}

const INVOICE_FOR: Record<RuleDirection, string> = {
  in: 'verkoopfactuur voor deze klant',
  out: 'creditfactuur voor deze klant',
  any: 'verkoopfactuur voor deze klant, of een creditfactuur als je geld terugbetaalt,',
};

/**
 * Why a VAT code cannot be used in a direct booking, or null when it can. A sale with the customer's VAT id is reported
 * per customer: rubric 3b in the EC sales list, 1e on an invoice with that VAT id. A bank transaction has no customer,
 * and an invoice is required, also for a prepayment (B245). Money that goes back to the customer needs a credit invoice.
 * `money` is the direction of the transaction, or of the booking rule. For money that comes in it also names the way for an
 * invoice that was made outside the app: a manual entry that names the customer (B263).
 */
export function directCodeRefusal(def: Pick<VatCodeDef, 'code' | 'direction' | 'baseRubric' | 'requiresCustomerVatId' | 'periodBasis'>, money: RuleDirection): string | null {
  if (!needsCustomerVatId(def)) return null;
  const refusal = `Btw-code ${def.code} vraagt het btw-id van de klant, en een banktransactie heeft geen klant. Maak een ${INVOICE_FOR[money]} en koppel de transactie daaraan.`;
  if (money === 'out') return refusal;
  const date = def.periodBasis === 'delivery_date' ? 'de datum van de levering of dienst' : 'de factuurdatum';
  return `${refusal} Is de factuur buiten Daelder gemaakt, boek de ontvangst dan op Vraagposten en maak een memoriaalboeking van Vraagposten naar de omzetrekening, met deze btw-code, de klant en ${date}.`;
}

/**
 * For a receipt that is matched to invoices with VAT: those with their VAT in a later quarter than that of the payment.
 * VAT on a prepayment is due on the day it is received (Wet OB 1968 art. 13 lid 2), and the app does not look at that day.
 * Whether it was a prepayment only the user knows (O33). `vatDate`: the VAT date of the invoice, or for a
 * correction a day in the quarter it corrects.
 */
export function earlyPaymentWarnings(bookingDate: string, invoices: readonly { number: string; vatDate: string }[], setting: VatSetting): BankBookingWarning[] {
  const paidIn = quarterOf(bookingDate);
  return invoices.flatMap(({ number, vatDate }): BankBookingWarning[] => {
    const vatIn = quarterOf(vatDate);
    const earlier = bookingDate < vatDate && quarterName(paidIn) !== quarterName(vatIn);
    if (!earlier || [bookingDate, vatDate].some((date) => vatPeriodOn(setting, date) === 'none')) return [];
    return [
      {
        code: 'payment_before_invoice',
        message:
          `Deze betaling is van ${formatDateNl(bookingDate)}, in ${quarterName(paidIn)}. De btw van factuur ${number} staat in ${quarterName(vatIn)}. ` +
          `Was het een vooruitbetaling, dan ben je de btw verschuldigd zodra je haar ontvangt (Wet OB artikel 13 lid 2), dus in ${quarterName(paidIn)}. ` +
          'Daelder kijkt voor de btw niet naar de dag van betalen. Kijk in welke aangifte deze btw hoort.',
      },
    ];
  });
}

/**
 * What to do with a credit that stays on a document (B284). For a customer: it goes back or is settled, and VAT is due on
 * a prepayment as soon as it is received. Nothing for a rounding, or for a credit note that was paid back too much.
 */
export function creditWarnings(credit: { /** In the direction of the bank. */ creditCents: Cents; purchase: boolean; /** VAT is declared on the day of the payment. */ withVat: boolean }): BankBookingWarning[] {
  const { creditCents, purchase, withVat } = credit;
  if (Math.abs(creditCents) <= 2 || purchase === creditCents > 0) return [];
  if (purchase) return [{ code: 'purchase_credit', message: 'Wat te veel is betaald, staat als tegoed bij de leverancier op het inkoopstuk. Laat het terugbetalen of verreken het met een volgende factuur.' }];
  return [
    {
      code: 'sales_credit',
      message:
        `Wat te veel is betaald, staat als tegoed van de klant op de factuur.${withVat ? ' Over dat tegoed is geen btw geboekt.' : ''} Heeft de klant per ongeluk te veel betaald, betaal het dan terug of verreken het met een volgende factuur.` +
        (withVat ? ' Is het een vooruitbetaling voor een latere levering of dienst, dan ben je over dat bedrag btw verschuldigd zodra je het ontvangt: maak er dan een factuur voor.' : ''),
    },
  ];
}

/**
 * A direct booking with VAT has no invoice or receipt behind it (PLAN.md fase 5). Input VAT is only
 * deductible with an invoice (B11); revenue with VAT belongs on a sales invoice. For a split booking the same
 * goes for the code of each line; a text that fits more lines is said once (B283).
 */
export function bankBookingWarnings(input: {
  type: BankBookingSpec['type'];
  vatCode?: string | null;
  /** For a split booking: the codes of its lines. */
  vatCodes?: readonly (string | null)[];
  codes: ReadonlyMap<string, VatCodeDef>;
  /** For a match: the written-off difference (bank direction), whether the items are purchases, and whether money came in. */
  writtenOff?: { differenceCents: Cents; purchase: boolean; received?: boolean };
}): BankBookingWarning[] {
  if (input.type === 'split') {
    const all = (input.vatCodes ?? []).flatMap((vatCode) => bankBookingWarnings({ type: 'direct', vatCode, codes: input.codes }));
    return [...new Map(all.map((w) => [w.message, w])).values()];
  }
  // B27: a payment difference is booked without VAT. When the VAT does change, the user corrects it (B158).
  if (input.type === 'match' && input.writtenOff) {
    const { differenceCents, purchase, received } = input.writtenOff;
    // The VAT in it is less than half a cent, also at 21% (B158).
    if (Math.abs(differenceCents) <= 2) return [];
    if (!purchase && differenceCents < 0) {
      return [{ code: 'sales_underpaid', message: 'Het verschil is zonder btw afgeboekt. Dat klopt als een bank kosten inhield. Gaf je korting of betaalt de klant de rest niet, dan mag de btw daarover omlaag: maak een creditfactuur.' }];
    }
    if (!purchase && received && differenceCents > 0) {
      return [{ code: 'sales_overpaid', message: 'Het verschil is zonder btw afgeboekt. Betaalde de klant bewust meer voor deze levering of dienst, dan ben je over dat bedrag ook btw verschuldigd: maak er een aanvullende factuur voor. Was het een vergissing, betaal het dan terug.' }];
    }
    if (purchase && differenceCents > 0) {
      return [{ code: 'purchase_underpaid', message: 'Er is minder betaald dan op het inkoopstuk staat. Betaal je het restant niet, dan moet je de btw die je daarover hebt afgetrokken terugbetalen, uiterlijk een jaar nadat je had moeten betalen. Vraag de leverancier om een creditnota. Was het een korting voor snel betalen, dan is dat alleen nodig als je er een creditnota voor krijgt.' }];
    }
    return [];
  }
  if (input.type !== 'direct' || !input.vatCode) return [];
  const def = input.codes.get(input.vatCode);
  if (!def || (def.mechanism === 'none' && !def.baseRubric)) return [];
  if (def.direction === 'purchase') {
    // A service from abroad: the VAT belongs to the quarter in which it was supplied, and this entry has only the day of
    // the payment (B166, B232, B245). For import with a permit it is the quarter of the day of import (B286).
    if (def.mechanism === 'reverse_charge' && countsOnDeliveryDate(def)) {
      const rubrics = [def.vatRubric ?? def.baseRubric, def.deductionRubric].filter((r) => r !== null).join(' en ');
      return [
        {
          code: 'vat_without_document',
          message:
            `Btw geboekt zonder factuur of bon. Deze btw (rubriek ${rubrics}) telt nu mee in het kwartaal van de betaling. ` +
            (countsOnImportDay(def)
              ? 'Bij invoer hoort ze in het kwartaal van de dag van invoer, de datum op het invoerdocument. Is dat een ander kwartaal, maak deze boeking dan ongedaan, zet het stuk bij Inkoop met die dag als leverdatum en koppel de betaling daaraan.'
              : 'Is de dienst in een ander kwartaal geleverd, maak deze boeking dan ongedaan, zet het stuk bij Inkoop met de leverdatum en koppel de betaling daaraan. Voorbelasting is alleen aftrekbaar met een factuur.'),
        },
      ];
    }
    return [{ code: 'vat_without_document', message: 'Btw geboekt zonder factuur of bon. Voorbelasting is alleen aftrekbaar met een factuur: upload het stuk bij Inkoop en koppel de betaling daaraan.' }];
  }
  return [{ code: 'revenue_without_invoice', message: 'Omzet met btw geboekt zonder verkoopfactuur. Maak een factuur en koppel de ontvangst daaraan, tenzij er geen factuurplicht is.' }];
}
