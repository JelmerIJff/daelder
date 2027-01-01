import { vatQuarterLabel } from '@/components/vat-correction';
import { CorrectionEntries, TermNotice, bookings, netVatText } from '@/components/vat-correction-list';
import { formatDateNl } from '@/core/sales-invoice';
import type { VatQuarter } from '@/services/closing';
import { ReturnParts } from './return-figures';

/** What happens to the corrections that are open on a quarter (B251, B252). */
function OpenStatus({ open }: { open: NonNullable<VatQuarter['openCorrections']> }) {
  const joins = open.joinsQuarter ? vatQuarterLabel(open.joinsQuarter) : 'het volgende kwartaal';
  if (open.verdict === 'nothing_to_declare') return <p>Er verandert geen bedrag in een aangifte. Ze tellen als verwerkt zodra je {joins} afsluit.</p>;
  if (open.verdict === 'supplement') {
    return (
      <p>
        <span className="font-semibold text-warning">Suppletie nodig, uiterlijk {formatDateNl(open.supplementDueDate!)}.</span> De termijn is acht weken en loopt vanaf de dag dat je de fout zag. Was dat voordat je de eerste correctie boekte, dan is de uiterste dag ook eerder.
      </p>
    );
  }
  return (
    <p>
      <span className="font-semibold">Kan mee in de aangifte van {joins}.</span> Bij het afsluiten van dat kwartaal kies je of ze meegaan.
    </p>
  );
}

function OpenCorrections({ d }: { d: VatQuarter }) {
  const open = d.openCorrections;
  if (!open) return null;
  return (
    <section className="mt-3 flex flex-col gap-2 text-sm" aria-labelledby={`open-corrections-heading-${d.quarter}`} data-testid={`open-corrections-${d.quarter}`}>
      <h3 id={`open-corrections-heading-${d.quarter}`} className="font-semibold">Open correcties op deze aangifte</h3>
      <CorrectionEntries entries={open.entries} />
      <p className="font-semibold">Per saldo {netVatText(open.netVatCents)}.</p>
      <TermNotice text={open.termNotice} />
      <OpenStatus open={open} />
    </section>
  );
}

/** Everything about corrections on a closed quarter, and the corrections on earlier quarters that went along in its return. */
export function ClosedQuarter({ d }: { d: VatQuarter }) {
  return (
    <>
      {d.includedCorrections.length > 0 && (
        <div className="flex flex-col gap-2 text-sm" data-testid={`included-corrections-${d.quarter}`}>
          {d.includedCorrections.map((g) => (
            <p key={vatQuarterLabel(g)}>
              Verwerkt bij deze aangifte: correcties op {vatQuarterLabel(g)} ({bookings(g.entries.length)}), per saldo {netVatText(g.netVatCents)}.
            </p>
          ))}
          {/* A correction on 3b alone adds nothing to this return. */}
          {d.includedCorrections.some((g) => g.rubrics.some((r) => r.rubric !== '3b')) && <ReturnParts quarter={d.quarter} figures={d} />}
        </div>
      )}
      <OpenCorrections d={d} />
    </>
  );
}
