import { quarterOf } from './reports';
import { correctionLimit, formatDateNl, quarterName } from './sales-invoice';

/** The texts about a purchase that replaces a reversed one (B242). What the reversal itself does is in reversal.ts. */

const sameQuarter = (a: string, b: string) => quarterName(quarterOf(a)) === quarterName(quarterOf(b));

/**
 * For a draft that replaces a reversed document: the reversal took the VAT out of another quarter than it was in, so
 * this draft belongs there too (B78). Null when both are in the same quarter. Dates are VAT dates.
 */
export function movedReversalText(vatDate: string, reversalVatDate: string): string | null {
  if (sameQuarter(vatDate, reversalVatDate)) return null;
  const from = quarterName(quarterOf(vatDate));
  return (
    `Dit concept vervangt een stuk waarvan de btw in ${from} staat. De tegenboeking haalt die btw uit de aangifte over ${quarterName(quarterOf(reversalVatDate))}. ` +
    'Geef dit concept daarom ook een factuurdatum in dat kwartaal, of in een later kwartaal als dat al is afgesloten; anders klopt de btw niet. ' +
    `Boek je het stuk niet opnieuw, dan is de hele btw van het oude stuk een correctie. ${correctionLimit(from)} ` +
    'Boek je het wel opnieuw en verschilt de btw meer dan EUR 1.000 van het oude stuk, dan moet dat verschil met een suppletie bij de Belastingdienst en mag het niet ook in de aangifte. ' +
    'Boek dit concept dan met de oude bedragen en de oude btw. Corrigeer daarna het hele verschil met een memoriaalboeking zonder btw-codes: het bedrag zonder btw op de kosten, het btw-bedrag op Btw-afdracht en het totaal op Crediteuren bij dit stuk.'
  );
}

/**
 * Why a service cannot be booked on a delivery date that takes no VAT any more (B166), and what to do. `replaced` are
 * the VAT dates of the document this draft replaces and of its reversal: that VAT is out of the return, so leaving it
 * out of this draft would lose it.
 */
export function closedServiceDateText(vatDate: string, closedReason: string, replaced: { vatDate: string; reversalVatDate: string } | null): string {
  const start = `De btw van deze dienst hoort bij de leverdatum ${formatDateNl(vatDate)}, en ${closedReason}.`;
  if (!replaced) {
    return `${start} Is die btw al aangegeven, kies dan de code zonder btw. Zo niet, en scheelt het hooguit EUR 1.000 aan btw, maak de leverdatum dan leeg: de btw gaat dan mee in de aangifte van de factuurdatum. Scheelt het meer, dan is een suppletie nodig.`;
  }
  const noVat = 'Kies geen code zonder btw, want dan ontbreekt de btw in de aangifte.';
  if (sameQuarter(replaced.vatDate, replaced.reversalVatDate)) {
    return `${start} De tegenboeking van het vorige stuk heeft de btw uit de aangifte gehaald. Maak de leverdatum leeg: de btw gaat dan mee in de aangifte van de factuurdatum. ${correctionLimit(quarterName(quarterOf(vatDate)))} ${noVat}`;
  }
  return `${start} De tegenboeking van het vorige stuk heeft de btw uit ${quarterName(quarterOf(replaced.reversalVatDate))} gehaald. Maak de leverdatum leeg en geef dit concept een factuurdatum in dat kwartaal, of in een later kwartaal als dat al is afgesloten. ${noVat}`;
}
