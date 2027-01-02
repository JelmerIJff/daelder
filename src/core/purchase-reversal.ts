import { quarterOf } from './reports';
import { correctionLimit, formatDateNl, quarterName } from './sales-invoice';

/** The texts about a purchase that replaces a reversed one (B242, B254). What the reversal itself does is in reversal.ts. */

interface Quarter {
  year: number;
  quarter: number;
}

const sameQuarter = (a: string, b: string) => quarterName(quarterOf(a)) === quarterName(quarterOf(b));

/**
 * For a draft that replaces a document whose reversal is a correction (B254). `belongs` is the quarter where the VAT of
 * the document belongs, `corrected` the one that the reversal corrects: a later one when the document was itself a
 * correction that went along in the return of that quarter.
 */
export function correctedReversalText(belongs: Quarter, corrected: Quarter): string {
  const same = quarterName(belongs) === quarterName(corrected);
  return (
    `Dit concept vervangt een stuk waarvan de tegenboeking een correctie is op de aangifte over ${quarterName(corrected)}. ` +
    (same
      ? 'Hoort de btw van dit concept ook in dat kwartaal, dan wordt het bij het boeken een correctie op dezelfde aangifte: samen zijn ze het verschil. '
      : `Daarin was de btw van dat stuk verwerkt. Hoort de btw van dit concept in ${quarterName(belongs)}, dan wordt het bij het boeken een correctie op die aangifte. `) +
    'Boek je het stuk niet opnieuw, dan is de hele btw van het oude stuk een correctie.'
  );
}

/**
 * For a draft that replaces a document that was a correction on `corrected`, undone by its reversal before it was in a
 * return (B254). `reopened`: the quarter was reopened since, so that it takes ordinary entries again (B255).
 */
export function undoneCorrectionText(corrected: Quarter, reopened: boolean): string {
  return (
    `Dit concept vervangt een stuk dat een correctie was op de aangifte over ${quarterName(corrected)}. De tegenboeking heeft die correctie opgeheven. ` +
    (reopened
      ? 'Dat kwartaal is heropend. Hoort de btw van dit concept erin, dan komt ze bij het boeken in de aangifte over dat kwartaal zelf.'
      : 'Hoort de btw van dit concept ook in dat kwartaal, dan wordt het bij het boeken weer een correctie op die aangifte.')
  );
}

/**
 * For a draft that replaces a document whose reversal is an ordinary entry in another quarter than the VAT was in, so
 * this draft belongs there too (B78). Null when both are in the same quarter. Dates are VAT dates. `nextReturn`: the first
 * quarter without a return.
 */
export function movedReversalText(vatDate: string, reversalVatDate: string, nextReturn: Quarter | null = null): string | null {
  if (sameQuarter(vatDate, reversalVatDate)) return null;
  const from = quarterName(quarterOf(vatDate));
  return (
    `Dit concept vervangt een stuk waarvan de btw in ${from} staat. De tegenboeking haalt die btw uit de aangifte over ${quarterName(quarterOf(reversalVatDate))}. ` +
    'Geef dit concept daarom ook een factuurdatum in dat kwartaal, of in een later kwartaal als dat al is afgesloten; anders klopt de btw niet. ' +
    `Boek je het stuk niet opnieuw, dan is de hele btw van het oude stuk een correctie. ${correctionLimit(from, { landsOn: reversalVatDate, nextReturn })} ` +
    'Boek je het wel opnieuw en verschilt de btw meer dan EUR 1.000 van het oude stuk, dan moet dat verschil met een suppletie bij de Belastingdienst en mag het niet ook in de aangifte. ' +
    `Boek dit concept dan met de oude bedragen en de oude btw. Boek daarna het verschil met een memoriaalboeking met btw-codes, met het totaal op Crediteuren bij dit stuk, en kies daarbij ${from} als het kwartaal dat ze verbetert.`
  );
}

/**
 * Why a service, or an import with a permit, cannot be booked on a delivery date that takes no VAT any more (B166, B286), and what to do. Only for a
 * quarter without a return closed in the app; otherwise the document is a correction (B250). `replaced` are
 * the VAT dates of the document this draft replaces and of its reversal: that VAT is out of the return, so leaving it
 * out of this draft would lose it. `lands`: the invoice date, where the VAT goes without a delivery date, and the first
 * quarter without a return. `returnFollows`: false when no return comes any more over the invoice date (B270). Without a
 * delivery date the code is then refused, so the text says what is left: a supplement (O41), and the code without VAT here.
 */
export function closedServiceDateText(vatDate: string, closedReason: string, replaced: { vatDate: string; reversalVatDate: string } | null, lands?: { invoiceDate: string; nextReturn: Quarter | null; returnFollows?: boolean }): string {
  const start = `De btw van dit stuk hoort bij de leverdatum ${formatDateNl(vatDate)}, en ${closedReason}.`;
  const noReturn =
    lands?.returnFollows === false
      ? `op de factuurdatum doe je geen btw-aangifte meer, dus die btw gaat met een suppletie bij de Belastingdienst, ook als het om EUR 1.000 of minder gaat. Die maak je buiten Daelder, want de aangifte over ${quarterName(quarterOf(vatDate))} is niet in Daelder afgesloten. Kies daarna in dit concept de code zonder btw: de btw staat dan in de suppletie en komt niet nog eens in Daelder.`
      : null;
  if (!replaced) {
    if (noReturn) return `${start} Is die btw al aangegeven, kies dan de code zonder btw. Zo niet: ${noReturn}`;
    return `${start} Is die btw al aangegeven, kies dan de code zonder btw. Zo niet, en scheelt het hooguit EUR 1.000 aan btw, maak de leverdatum dan leeg: de btw gaat dan mee in de aangifte van de factuurdatum. Scheelt het meer, dan is een suppletie bij de Belastingdienst nodig. Die maak je buiten Daelder, want de aangifte over dat kwartaal is niet in Daelder afgesloten.`;
  }
  const noVat = 'Kies geen code zonder btw, want dan ontbreekt de btw in de aangifte.';
  if (sameQuarter(replaced.vatDate, replaced.reversalVatDate)) {
    const taken = `${start} De tegenboeking van het vorige stuk heeft de btw uit de aangifte gehaald.`;
    if (noReturn) return `${taken} ${noReturn[0]!.toUpperCase()}${noReturn.slice(1)}`;
    return `${taken} Maak de leverdatum leeg: de btw gaat dan mee in de aangifte van de factuurdatum. ${correctionLimit(quarterName(quarterOf(vatDate)), lands && { landsOn: lands.invoiceDate, nextReturn: lands.nextReturn })} ${noVat}`;
  }
  return `${start} De tegenboeking van het vorige stuk heeft de btw uit ${quarterName(quarterOf(replaced.reversalVatDate))} gehaald. Maak de leverdatum leeg en geef dit concept een factuurdatum in dat kwartaal, of in een later kwartaal als dat al is afgesloten. ${noVat}`;
}
