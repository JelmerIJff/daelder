import { longDate } from './bank-guides';
import { type Cents, formatEuro } from './money';

/** The accounts that only hold an amount for a while: Kruisposten and Vraagposten (B247). */
export const CLEARING_ROLES = ['transfers', 'suspense'] as const;
export type ClearingRole = (typeof CLEARING_ROLES)[number];

/** What to check about a balance on such an account at the end of a period, or null when there is nothing to say. */
export function clearingNotice(input: { role: string | null; name: string; balanceCents: Cents; date: string }): string | null {
  const { role, name, balanceCents, date } = input;
  if (balanceCents === 0 || !CLEARING_ROLES.some((r) => r === role)) return null;
  const balance = `Op ${longDate(date)} staat er nog ${formatEuro(balanceCents)} op ${name}.`;
  return role === 'transfers'
    ? `${balance} Dat kan kloppen: een overboeking die op de laatste dag is verstuurd en pas daarna is ontvangen. Kijk anders of beide kanten van elke overboeking zijn geboekt.`
    : `${balance} Dat zijn bedragen die nog geen plek hebben. Zoek uit waar ze horen en boek ze daarheen. Kan dat nog niet, dan mag het bedrag blijven staan.`;
}

/** The accounts with a balance per document; what stays there without one is worth a look when a year is closed (B280). */
export const OPEN_ITEM_ROLES = ['debtors', 'creditors'] as const;

/** What to check about a balance on debtors or creditors that belongs to no document, or null when there is nothing to say. */
export function withoutDocumentNotice(input: { role: string | null; name: string; balanceCents: Cents; date: string }): string | null {
  const { role, name, balanceCents, date } = input;
  if (balanceCents === 0 || !OPEN_ITEM_ROLES.some((r) => r === role)) return null;
  const document = role === 'debtors' ? 'factuur' : 'bon';
  return (
    `Op ${longDate(date)} staat er ${formatEuro(Math.abs(balanceCents))} (${balanceCents > 0 ? 'debet' : 'credit'}) op ${name} zonder ${document}, bijvoorbeeld een vooruitbetaling of een creditfactuur van voor de start. ` +
    `Hoort het bij een ${document} die er nu wel is, of komt het niet meer terug? Verreken het dan of boek het af met een memoriaalboeking. Anders mag het blijven staan.`
  );
}
