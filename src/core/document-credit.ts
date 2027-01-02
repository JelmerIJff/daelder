import { type Cents, formatEuro } from './money';

/**
 * A payment that is too high can stay as a credit on the document (B284): what is open then has the other sign than the
 * total. Both amounts go the same way: positive is to be received on a sales invoice, and to be paid on a purchase
 * document; a credit note has a negative total.
 */
export function documentCreditCents(totalCents: Cents, openCents: Cents): Cents {
  return totalCents !== 0 && openCents !== 0 && Math.sign(openCents) !== Math.sign(totalCents) ? Math.abs(openCents) : 0;
}

/** Nothing has to be paid on it any more: nothing is open, or there is a credit on it. */
export function isSettled(totalCents: Cents, openCents: Cents): boolean {
  return openCents === 0 || documentCreditCents(totalCents, openCents) > 0;
}

/** How much was paid too much, whose credit that is and how it goes away again; null without a credit. */
export function documentCreditText(side: 'sales' | 'purchase', totalCents: Cents, openCents: Cents): string | null {
  const credit = documentCreditCents(totalCents, openCents);
  if (credit === 0) return null;
  const [document, other, account, both] = side === 'sales' ? ['deze factuur', 'de klant', 'Debiteuren', 'facturen'] : ['dit stuk', 'de leverancier', 'Crediteuren', 'stukken'];
  const invoice = totalCents > 0;
  // What is paid too much is a credit of whoever paid it.
  const ours = (side === 'purchase') === invoice;
  return (
    `Er is ${formatEuro(credit)} te veel ${invoice ? 'betaald' : 'terugbetaald'}. Dat is ${ours ? `jouw tegoed bij ${other}` : `een tegoed van ${other}`}. ` +
    `Wordt het terugbetaald, koppel die banktransactie dan aan ${document}. Gaat het van een volgende factuur af, koppel de betaling daarvan dan aan allebei. ` +
    `Blijft er niets te betalen over, verreken het tegoed dan met een memoriaalboeking: een regel op ${account} voor elk van de twee ${both}.`
  );
}
