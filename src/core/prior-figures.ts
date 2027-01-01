import { z } from 'zod';
import { type Cents, formatEuro } from './money';
import { formatDateNl } from './sales-invoice';
import { RUBRICS, type Rubric } from './vat';
import { type VatClosingLineInput, addTotals, perRubric, quarterOf } from './vat-closing';
import { type RubricTotals, sumByRubric } from './vat-report';

/**
 * The figures of the previous package over the first days of a VAT quarter, up to the last day of an auditfile (B268).
 * They are part of the return that Daelder makes over that quarter.
 */

export type PriorRubrics = RubricTotals['rubrics'];

/** Rubrics that have no VAT on the form. */
const WITHOUT_VAT: ReadonlySet<Rubric> = new Set(['1e', '3a', '3b', '3c']);
export const priorHasVat = (r: Rubric): boolean => !WITHOUT_VAT.has(r);
export const priorHasBase = (r: Rubric): boolean => r !== '5b';

/** Far above any amount here, and low enough to add them all up in whole cents. */
const MAX_CENTS = 10_000_000_000_000;
const cents = z.number().int().min(-MAX_CENTS).max(MAX_CENTS);

/** Every rubric, exact in cents; negative is possible. 5b has VAT only, and 1e, 3a, 3b and 3c have none. */
export const priorRubricsSchema = z
  .record(z.enum(RUBRICS), z.object({ baseCents: cents, vatCents: cents }).strict())
  .refine((v) => RUBRICS.every((r) => (priorHasBase(r) || v[r]?.baseCents === 0) && (priorHasVat(r) || v[r]?.vatCents === 0)), 'Rubriek 5b heeft geen omzet, en de rubrieken 1e, 3a, 3b en 3c hebben geen btw.');

/** The figures with 5a, 5b and the total. Throws when they are not valid. */
export function priorTotals(rubrics: PriorRubrics): RubricTotals {
  return addTotals(priorRubricsSchema.parse(rubrics));
}

/** What the imported entries put on the VAT accounts in those days, with the signs of 5a and 5b. */
export interface VatOnAccounts {
  dueCents: Cents;
  deductibleCents: Cents;
}

/** What the lines of the auditfile over those days come to: the proposal for the figures, and the VAT accounts as a help. */
export function priorProposal(lines: readonly VatClosingLineInput[]): { rubrics: PriorRubrics; onAccounts: VatOnAccounts } {
  const { rubrics } = sumByRubric(lines);
  const on = (account: VatClosingLineInput['account']) => lines.reduce((a, l) => (l.account === account ? a + BigInt(l.amountCents) : a), 0n);
  return {
    rubrics: perRubric((r) => ({ baseCents: priorHasBase(r) ? rubrics[r].baseCents : 0, vatCents: priorHasVat(r) ? rubrics[r].vatCents : 0 })),
    onAccounts: { dueCents: Number(-on('vat_payable')), deductibleCents: Number(on('vat_receivable')) },
  };
}

export const samePriorRubrics = (a: PriorRubrics, b: PriorRubrics): boolean => RUBRICS.every((r) => a[r].baseCents === b[r].baseCents && a[r].vatCents === b[r].vatCents);

/** Said when the VAT of the figures is not what the auditfile has on the VAT accounts. It can be right, so it holds nothing up. */
export function priorVatWarning({ due5aCents, input5bCents }: Pick<RubricTotals, 'due5aCents' | 'input5bCents'>, on: VatOnAccounts): string | null {
  if (due5aCents === on.dueCents && input5bCents === on.deductibleCents) return null;
  return `In de cijfers van je vorige pakket staat ${formatEuro(due5aCents)} verschuldigde btw en ${formatEuro(input5bCents)} voorbelasting. Volgens de auditfile is in die dagen ${formatEuro(on.dueCents)} op Te betalen btw geboekt en ${formatEuro(on.deductibleCents)} op Te vorderen btw. Dat kan kloppen, bijvoorbeeld als daar ook een betaling van een eerdere aangifte op staat. Kijk het na in je vorige pakket. Blijft er na het afsluiten een saldo op die rekeningen staan, dan staat dat bij het kwartaal.`;
}

/** The figures of the previous package in one return, as the reports count them. */
export interface PriorPart {
  /** The first day of the quarter. */
  from: string;
  /** The last imported day. */
  through: string;
  rubrics: PriorRubrics;
}

/** "de aangifte over kwartaal 4 van 2025" */
export function priorReturnName({ from }: Pick<PriorPart, 'from'>): string {
  const { year, quarter } = quarterOf(from);
  return `de aangifte over kwartaal ${quarter} van ${year}`;
}

const netText = (cents: Cents) => (cents === 0 ? 'per saldo geen btw' : `${formatEuro(Math.abs(cents))} ${cents > 0 ? 'te betalen' : 'terug'}`);

/**
 * What to say about imported lines on these VAT dates (B260): in which returns made here their days count, through the
 * figures of the previous package. `none`: what holds for the other days. Null without lines.
 */
export function importedDaysText(dates: readonly string[], parts: readonly PriorPart[], none: string): string | null {
  if (dates.length === 0) return null;
  const isIn = (date: string, p: PriorPart) => p.from <= date && date <= p.through;
  const used = parts.filter((p) => dates.some((d) => isIn(d, p)));
  if (used.length === 0) return none;
  const all = dates.every((d) => used.some((p) => isIn(d, p)));
  const which = used.map((p) => `${all ? 'De' : 'Alleen de'} dagen van ${formatDateNl(p.from)} tot en met ${formatDateNl(p.through)} tellen mee in ${priorReturnName(p)}.`);
  return [...(all ? [] : [none]), ...which].join(' ');
}

/** Said of a return with other figures than the auditfile has; `returnTotalCents` is its exact total. */
export function otherPriorFiguresText(part: PriorPart, importedTotalCents: Cents, returnTotalCents: Cents): string {
  return `In ${priorReturnName(part)} staan voor de dagen tot en met ${formatDateNl(part.through)} andere cijfers dan in de auditfile: ${netText(priorTotals(part.rubrics).totalCents)} in plaats van ${netText(importedTotalCents)}. De hele aangifte komt daarmee exact op ${netText(returnTotalCents)}.`;
}

/** Said of a period that holds only a part of those days: the figures cannot be divided. */
export function priorLeftOutText(part: PriorPart): string {
  return `In ${priorReturnName(part)} zitten ook de cijfers uit je vorige pakket tot en met ${formatDateNl(part.through)}. Dit overzicht heeft maar een deel van die dagen, dus die cijfers tellen hier niet mee in wat je in Daelder aangeeft. Kies het hele kwartaal om ze te zien.`;
}
