import { describe, expect, it } from 'vitest';
import { type DamagedFile, type MissingPdf, missingPdfNotices, missingPdfText } from './missing-pdfs';

const missing = (number: string, reason: MissingPdf['reason'], over: Partial<MissingPdf> = {}): MissingPdf => ({ number, reason, kind: 'invoice', invoiceDate: '2026-06-15', customer: 'Klant BV', ...over });

describe('what the export of documents says about invoices without a pdf', () => {
  it('says nothing when every invoice has one', () => {
    expect(missingPdfNotices([])).toEqual([]);
    expect(missingPdfText([])).toBeNull();
  });

  it('names one invoice whose pdf could not be made, and points to the list', () => {
    expect(missingPdfNotices([missing('2026-0001', 'failed')])).toEqual([
      'Van 1 verkoopfactuur kon geen pdf worden gemaakt, dus die zit niet in de zip: 2026-0001. Maak de export later nog een keer.',
      'De hele lijst staat in niet-in-de-export.txt in de zip.',
    ]);
  });

  it('names five at most and counts the others', () => {
    const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => missing(`2026-000${n}`, 'failed'));
    expect(missingPdfNotices(seven)[0]).toBe('Van 7 verkoopfacturen kon geen pdf worden gemaakt, dus die zitten niet in de zip: 2026-0001, 2026-0002, 2026-0003, 2026-0004, 2026-0005 en nog 2. Maak de export later nog een keer.');
  });

  it('says how many are left for the next export, and where the original of an imported invoice is', () => {
    expect(missingPdfNotices([missing('V-1', 'imported'), missing('V-2', 'imported'), missing('2026-0009', 'left')])).toEqual([
      'De export maakt per keer hooguit een halve minuut lang pdf\'s die er nog niet zijn. Van 1 verkoopfactuur is er nog geen, dus die zit niet in de zip. Maak de export nog een keer, dan gaat hij verder.',
      '2 verkoopfacturen komen uit je vorige pakket en zitten niet in de zip: V-1, V-2. Daelder maakt daar geen pdf van. De originelen staan in dat pakket.',
      'De hele lijst staat in niet-in-de-export.txt in de zip.',
    ]);
    expect(missingPdfNotices([missing('V-1', 'imported')])[0]).toBe('1 verkoopfactuur komt uit je vorige pakket en zit niet in de zip: V-1. Daelder maakt daar geen pdf van. Het origineel staat in dat pakket.');
  });

  it('lists every one of them in the file, per reason', () => {
    const text = missingPdfText([missing('V-1', 'imported', { invoiceDate: '2024-12-02' }), missing('2026-0001', 'failed'), missing('2026-0002', 'left', { kind: 'credit_note' })])!;
    expect(text.split('\r\n')).toEqual([
      '\ufeffVerkoopfacturen waarvan geen pdf in deze zip zit',
      '',
      'De pdf kon niet worden gemaakt. Maak de export later nog een keer.',
      '- Factuur 2026-0001 van 15-06-2026, Klant BV',
      '',
      'De pdf is nog niet gemaakt. De export doet dat per keer hooguit een halve minuut lang. Maak de export nog een keer, dan gaat hij verder.',
      '- Creditfactuur 2026-0002 van 15-06-2026, Klant BV',
      '',
      'De factuur komt uit je vorige pakket. Daelder maakt daar geen pdf van. Het origineel staat in dat pakket.',
      '- Factuur V-1 van 02-12-2024, Klant BV',
      '',
    ]);
  });
});

describe('what the export of documents says about files that are missing or damaged in the storage (B279)', () => {
  const damaged = (filename: string, over: Partial<DamagedFile> = {}): DamagedFile => ({ filename, kind: 'purchase', storedOn: '2026-02-03', invoiceNumbers: [], entryNos: [], ...over });

  it('names one file with what it belongs to, and points to the list', () => {
    expect(missingPdfNotices([], [damaged('bon.pdf', { invoiceNumbers: ['F-12'], entryNos: [14, 15] })])).toEqual([
      '1 bestand is beschadigd of ontbreekt in de opslag en zit niet in de zip: bon.pdf (factuur F-12, boeking 14 en 15). Upload precies hetzelfde bestand opnieuw op de plek waar het hoort, of zet het terug uit een backup.',
      'De hele lijst staat in niet-in-de-export.txt in de zip.',
    ]);
  });

  it('names five at most, next to the invoices without a pdf', () => {
    const notices = missingPdfNotices([missing('2026-0001', 'failed')], [1, 2, 3, 4, 5, 6].map((n) => damaged(`${n}.pdf`)));
    expect(notices).toHaveLength(3);
    expect(notices[0]).toContain('6 bestanden zijn beschadigd of ontbreken in de opslag en zitten niet in de zip: 1.pdf, 2.pdf, 3.pdf, 4.pdf, 5.pdf en nog 1.');
    expect(notices[1]).toContain('2026-0001');
  });

  it('gives a sales invoice no advice to upload it, because only a backup has the same pdf', () => {
    const pdf = damaged('factuur-2026-0001.pdf', { kind: 'sales_pdf', invoiceNumbers: ['2026-0001'], entryNos: [3] });
    expect(missingPdfNotices([], [pdf])[0]).toBe('1 bestand is beschadigd of ontbreekt in de opslag en zit niet in de zip: factuur-2026-0001.pdf (factuur 2026-0001, boeking 3). Zet het terug uit een backup.');
    expect(missingPdfNotices([], [pdf, damaged('bon.pdf')])[0]).toMatch(/Upload precies dezelfde bestanden opnieuw op de plek waar ze horen, of zet ze terug uit een backup\. De pdf van een verkoopfactuur komt alleen uit een backup terug\.$/);
  });

  it('lists every one of them in the file, before the invoices without a pdf', () => {
    const text = missingPdfText([missing('2026-0001', 'failed')], [damaged('bon.pdf', { invoiceNumbers: ['F-12'], entryNos: [14] }), damaged('bank.xml', { kind: 'bank_file' })])!;
    expect(text.split('\r\n')).toEqual([
      '\ufeffBestanden die beschadigd zijn of ontbreken in de opslag',
      '',
      'Upload precies dezelfde bestanden opnieuw op de plek waar ze horen, of zet ze terug uit een backup.',
      '- bon.pdf (factuur F-12, boeking 14), bon of inkoopfactuur, bewaard op 03-02-2026',
      '- bank.xml, bankbestand, bewaard op 03-02-2026',
      '',
      'Verkoopfacturen waarvan geen pdf in deze zip zit',
      '',
      'De pdf kon niet worden gemaakt. Maak de export later nog een keer.',
      '- Factuur 2026-0001 van 15-06-2026, Klant BV',
      '',
    ]);
  });
});
