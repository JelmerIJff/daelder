import { formatDateNl } from './sales-invoice';

/** What the export of documents tells about final sales invoices whose PDF is not in the zip, and about files that the storage does not have any more (B279). */

/** How long one export makes PDFs that are not there yet; the texts below say "een halve minuut". */
export const MAKE_PDFS_MS = 30_000;

export const MISSING_PDFS_FILE = 'niet-in-de-export.txt';

export interface MissingPdf {
  number: string;
  kind: 'invoice' | 'credit_note';
  invoiceDate: string;
  customer: string;
  /** Making it went wrong; the time of this export was up; or it comes from the previous package, so there is none by design (B200). */
  reason: 'failed' | 'left' | 'imported';
}

/** A document whose file is missing in the storage, or is not the file that was stored. */
export interface DamagedFile {
  filename: string;
  /** The kind of document, as in the manifest. */
  kind: string;
  storedOn: string;
  /** The sales or purchase invoice it is the file of. */
  invoiceNumbers: string[];
  /** The bookings it belongs to. */
  entryNos: number[];
}

const NAMED = 5;

const named = (all: readonly string[]) => {
  const names = all.slice(0, NAMED).join(', ');
  return all.length > NAMED ? `${names} en nog ${all.length - NAMED}` : names;
};
const numbers = (list: readonly MissingPdf[]) => named(list.map((m) => m.number));

const KINDS: Record<string, string> = {
  purchase: 'bon of inkoopfactuur',
  sales_pdf: 'pdf van een verkoopfactuur',
  bank_file: 'bankbestand',
  ledger_file: 'auditfile',
  logo: 'logo',
  export: 'export',
  attachment: 'stuk bij een boeking',
};

const and = new Intl.ListFormat('nl');
const withOwner = (d: DamagedFile) => {
  const owner = [
    ...(d.invoiceNumbers.length > 0 ? [`factuur ${and.format(d.invoiceNumbers)}`] : []),
    ...(d.entryNos.length > 0 ? [`boeking ${and.format(d.entryNos.map(String))}`] : []),
  ].join(', ');
  return owner ? `${d.filename} (${owner})` : d.filename;
};

/** The same bytes again repair a file; the pdf of a sales invoice is made once, so only a backup has it. */
function repairAdvice(damaged: readonly DamagedFile[], one: boolean): string {
  const pdfs = damaged.filter((d) => d.kind === 'sales_pdf').length;
  const restore = one ? 'et het terug uit een backup.' : 'et ze terug uit een backup.';
  if (pdfs === damaged.length) return `Z${restore}`;
  const upload = one ? 'Upload precies hetzelfde bestand opnieuw op de plek waar het hoort' : 'Upload precies dezelfde bestanden opnieuw op de plek waar ze horen';
  return `${upload}, of z${restore}${pdfs > 0 ? ' De pdf van een verkoopfactuur komt alleen uit een backup terug.' : ''}`;
}

const withReason = (list: readonly MissingPdf[], reason: MissingPdf['reason']) => list.filter((m) => m.reason === reason);

/** For the screen and MCP: one sentence or more per reason. Empty when every invoice has its PDF and every file is there. */
export function missingPdfNotices(missing: readonly MissingPdf[], damaged: readonly DamagedFile[] = []): string[] {
  if (missing.length === 0 && damaged.length === 0) return [];
  const [failed, left, imported] = [withReason(missing, 'failed'), withReason(missing, 'left'), withReason(missing, 'imported')];
  const count = (list: readonly MissingPdf[]) => `${list.length} ${list.length === 1 ? 'verkoopfactuur' : 'verkoopfacturen'}`;
  const notInZip = (list: readonly MissingPdf[]) => (list.length === 1 ? 'dus die zit niet in de zip' : 'dus die zitten niet in de zip');
  const single = damaged.length === 1;
  return [
    ...(damaged.length > 0
      ? [`${single ? '1 bestand is beschadigd of ontbreekt in de opslag en zit' : `${damaged.length} bestanden zijn beschadigd of ontbreken in de opslag en zitten`} niet in de zip: ${named(damaged.map(withOwner))}. ${repairAdvice(damaged, single)}`]
      : []),
    ...(failed.length > 0 ? [`Van ${count(failed)} kon geen pdf worden gemaakt, ${notInZip(failed)}: ${numbers(failed)}. Maak de export later nog een keer.`] : []),
    ...(left.length > 0 ? [`De export maakt per keer hooguit een halve minuut lang pdf's die er nog niet zijn. Van ${count(left)} is er nog geen, ${notInZip(left)}. Maak de export nog een keer, dan gaat hij verder.`] : []),
    ...(imported.length > 0
      ? [
          imported.length === 1
            ? `${count(imported)} komt uit je vorige pakket en zit niet in de zip: ${numbers(imported)}. Daelder maakt daar geen pdf van. Het origineel staat in dat pakket.`
            : `${count(imported)} komen uit je vorige pakket en zitten niet in de zip: ${numbers(imported)}. Daelder maakt daar geen pdf van. De originelen staan in dat pakket.`,
        ]
      : []),
    `De hele lijst staat in ${MISSING_PDFS_FILE} in de zip.`,
  ];
}

/** The text file in the zip with every one of them; null when there is nothing to say. With a BOM, as the CSV next to it. */
export function missingPdfText(missing: readonly MissingPdf[], damaged: readonly DamagedFile[] = []): string | null {
  if (missing.length === 0 && damaged.length === 0) return null;
  const section = (reason: MissingPdf['reason'], intro: string) => {
    const list = withReason(missing, reason);
    return list.length === 0 ? [] : ['', intro, ...list.map((m) => `- ${m.kind === 'credit_note' ? 'Creditfactuur' : 'Factuur'} ${m.number} van ${formatDateNl(m.invoiceDate)}, ${m.customer}`)];
  };
  const files = ['Bestanden die beschadigd zijn of ontbreken in de opslag', '', repairAdvice(damaged, false), ...damaged.map((d) => `- ${withOwner(d)}, ${KINDS[d.kind] ?? d.kind}, bewaard op ${formatDateNl(d.storedOn)}`), ''];
  const pdfs = [
    'Verkoopfacturen waarvan geen pdf in deze zip zit',
    ...section('failed', 'De pdf kon niet worden gemaakt. Maak de export later nog een keer.'),
    ...section('left', 'De pdf is nog niet gemaakt. De export doet dat per keer hooguit een halve minuut lang. Maak de export nog een keer, dan gaat hij verder.'),
    ...section('imported', 'De factuur komt uit je vorige pakket. Daelder maakt daar geen pdf van. Het origineel staat in dat pakket.'),
    '',
  ];
  return `\ufeff${[...(damaged.length > 0 ? files : []), ...(missing.length > 0 ? pdfs : [])].join('\r\n')}`;
}
