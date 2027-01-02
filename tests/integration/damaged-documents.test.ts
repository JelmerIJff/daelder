import '../helpers/storage';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { GET as downloadRoute } from '../../src/app/api/documenten/[id]/route';
import { GET as receiptRoute } from '../../src/app/(app)/inkoop/[id]/bestand/route';
import { GET as documentRoute } from '../../src/app/(app)/stukken/[id]/route';
import { GET as pdfRoute } from '../../src/app/(app)/verkoop/[id]/pdf/route';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { S3Storage, getStorage, isFileLost, storageKey } from '../../src/lib/storage';
import { type Ctx } from '../../src/services/context';
import { readDocument } from '../../src/services/documents';
import { attachEntryDocument } from '../../src/services/entry-documents';
import { requestExport } from '../../src/services/export';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { previewLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { getSalesInvoicePdf } from '../../src/services/sales-invoices';
import { uploadLogo } from '../../src/services/settings';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { startFakeS3 } from '../helpers/fake-s3';
import { miniXaf } from '../helpers/mini-xaf';
import { pdfBytes } from '../helpers/purchases';
import { completeSeller, draft, dutchCustomer, finalInvoice } from '../helpers/sales';
import { parseCsv, readZip } from '../helpers/zip';

// B279: a file that is missing or damaged in the storage is left out of the export and named there, is not opened, and
// is repaired by the same file. Invented data only, in the folder of the tests.

const session = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/session', () => ({ requireSessionCtx: async () => session.ctx as Ctx }));
afterAll(closePdfBrowser);

const REFUSAL = 'Dit bestand is beschadigd of ontbreekt in de opslag. Upload het opnieuw, of zet het terug uit een backup.';
const EXPORT_REFUSAL = 'Deze export is beschadigd of ontbreekt in de opslag. Maak hem opnieuw bij Rapporten, Export.';
const PDF_REFUSAL = 'Dit bestand is beschadigd of ontbreekt in de opslag. Zet het terug uit een backup.';

async function fileOf(documentId: string): Promise<string> {
  const [row] = (await asOwner<{ storage_key: string }>('select storage_key from documents where id = $1', [documentId])).rows;
  return path.join(process.env.STORAGE_DIR!, row!.storage_key);
}
const lose = async (documentId: string) => rm(await fileOf(documentId));
const damage = async (documentId: string) => writeFile(await fileOf(documentId), 'half a fi');

async function bookedReceipt(ctx: Ctx, name: string, bytes: Uint8Array<ArrayBuffer>) {
  const contactId = (await dutchCustomer(ctx)).id;
  const doc = await uploadPurchaseDocument(ctx, { filename: name, bytes });
  await updatePurchaseDocumentDraft(ctx, { id: doc.id, contactId, invoiceNumber: 'F-12', invoiceDate: '2026-05-01', lines: [{ ledgerAccountId: await accountId(ctx.administrationId, '4200'), vatCodeId: await vatCodeId(ctx.administrationId, 'IGEEN'), amountCents: 100 }] });
  return bookPurchaseDocument(ctx, { id: doc.id });
}

async function exported(ctx: Ctx) {
  const made = await requestExport(ctx, { kind: 'documents_zip' });
  const files = readZip((await readDocument(ctx, made.id)).bytes);
  const { header, rows } = parseCsv(files.get('documenten.csv')!.toString('utf8'));
  return { notices: made.notices, files, list: files.get('niet-in-de-export.txt')?.toString('utf8') ?? null, manifest: rows.map((r) => Object.fromEntries(r.map((v, i) => [header[i]!, v]))) };
}

describe('the export of documents with a missing and a damaged file', () => {
  it('has every other file, and names these with what they belong to', async () => {
    const { ctx } = await createTenant('Beschadigd export');
    const receipt = await bookedReceipt(ctx, 'bon.pdf', pdfBytes());
    const whole = await uploadPurchaseDocument(ctx, { filename: 'heel.pdf', bytes: pdfBytes() });
    const [bank, costs] = [await accountId(ctx.administrationId, '0510'), await accountId(ctx.administrationId, '4200')];
    const entry = await createManualEntryDraft(ctx, { date: '2026-05-02', description: 'Met contract', lines: [{ ledgerAccountId: costs, amountCents: 100 }, { ledgerAccountId: bank, amountCents: -100 }] });
    const contract = await attachEntryDocument(ctx, { target: { manualEntryId: entry.id }, filename: 'contract.pdf', bytes: pdfBytes() });
    const { entryNo } = await postManualEntry(ctx, { id: entry.id });
    const receiptEntry = (await asOwner<{ n: number }>('select entry_no::int as n from journal_entries where purchase_document_id = $1', [receipt.id])).rows[0]!.n;
    await lose(receipt.documentId!);
    await damage(contract.documentId);

    const { notices, files, list, manifest } = await exported(ctx);
    expect(notices).toEqual([
      `2 bestanden zijn beschadigd of ontbreken in de opslag en zitten niet in de zip: bon.pdf (factuur F-12, boeking ${receiptEntry}), contract.pdf (boeking ${entryNo}). Upload precies dezelfde bestanden opnieuw op de plek waar ze horen, of zet ze terug uit een backup.`,
      'De hele lijst staat in niet-in-de-export.txt in de zip.',
    ]);
    expect(list).toContain(`- bon.pdf (factuur F-12, boeking ${receiptEntry}), bon of inkoopfactuur, bewaard op `);
    expect(list).toContain(`- contract.pdf (boeking ${entryNo}), stuk bij een boeking, bewaard op `);
    expect([...files.keys()].filter((f) => f.startsWith('documenten/'))).toEqual([expect.stringContaining('heel.pdf')]);
    const inManifest = (id: string) => manifest.find((m) => m.id === id);
    for (const id of [receipt.documentId!, contract.documentId]) expect(inManifest(id)).toMatchObject({ bestand: '', niet_in_zip: 'beschadigd of ontbreekt in de opslag' });
    expect(inManifest(whole.documentId!)).toMatchObject({ bestand: expect.stringContaining('heel.pdf'), niet_in_zip: '' });
  });

  it('names a sales invoice whose stored pdf is damaged, and does not make another one', async () => {
    const { ctx } = await createTenant('Beschadigde factuur');
    await completeSeller(ctx);
    const invoice = await finalInvoice(ctx, (await dutchCustomer(ctx)).id);
    const { documentId } = await getSalesInvoicePdf(ctx, invoice.id);
    await damage(documentId!);
    await expect(getSalesInvoicePdf(ctx, invoice.id)).rejects.toMatchObject({ code: 'not_found', message: PDF_REFUSAL });
    session.ctx = ctx;
    const answer = await pdfRoute(new Request(`http://localhost/verkoop/${invoice.id}/pdf`), { params: Promise.resolve({ id: invoice.id }) });
    expect([answer.status, await answer.text()]).toEqual([404, PDF_REFUSAL]);
    const { notices, files } = await exported(ctx);
    expect(notices![0]).toMatch(new RegExp(`\\(factuur ${invoice.number}, boeking \\d+\\)\\. Zet het terug uit een backup\\.$`));
    expect([...files.keys()].filter((f) => f.startsWith('documenten/'))).toEqual([]);
  });

  it.each([['missing', lose], ['damaged', damage]] as const)('%s earlier export: says that it can be made again', async (_, harm) => {
    const { ctx } = await createTenant('Export weg');
    const made = await requestExport(ctx, { kind: 'tables_csv' });
    await harm(made.id);
    await expect(readDocument(ctx, made.id)).rejects.toMatchObject({ code: 'not_found', message: EXPORT_REFUSAL });
    const answer = await downloadRoute(new Request(made.downloadUrl), { params: Promise.resolve({ id: made.id }) });
    expect([answer.status, await answer.text()]).toEqual([404, expect.stringContaining(EXPORT_REFUSAL)]);
    expect((await readDocument(ctx, (await requestExport(ctx, { kind: 'tables_csv' })).id)).bytes.length).toBeGreaterThan(1000);
  });

  it('stops when the storage itself does not answer: that says nothing about the files', async () => {
    const { ctx } = await createTenant('Opslag weg');
    await uploadPurchaseDocument(ctx, { filename: 'bon.pdf', bytes: pdfBytes() });
    const get = vi.spyOn(getStorage(), 'get').mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    await expect(requestExport(ctx, { kind: 'documents_zip' })).rejects.toThrow('ECONNREFUSED');
    get.mockRestore();
  });
});

describe('a logo or an auditfile that is missing or damaged', () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

  it.each([['missing', lose], ['damaged', damage]] as const)('%s logo: the pdf of an invoice says so, and the same upload repairs it', async (_, harm) => {
    const { ctx } = await createTenant('Logo weg');
    await completeSeller(ctx);
    const logo = await uploadLogo(ctx, { filename: 'logo.png', mimeType: 'image/png', bytes: PNG });
    const invoice = await draft(ctx, (await dutchCustomer(ctx)).id);
    await harm(logo.id);
    await expect(getSalesInvoicePdf(ctx, invoice.id)).rejects.toMatchObject({ code: 'not_found', message: 'Het logo is beschadigd of ontbreekt in de opslag. Upload het opnieuw bij Instellingen, of haal het daar weg.' });
    await uploadLogo(ctx, { filename: 'logo.png', mimeType: 'image/png', bytes: PNG });
    expect((await getSalesInvoicePdf(ctx, invoice.id)).bytes.length).toBeGreaterThan(1000);
  });

  it('a damaged auditfile: the preview of the import says so, and the same upload repairs it', async () => {
    const { ctx } = await createTenant('Auditfile weg');
    const bytes = miniXaf({ year: 2024, txs: [{ date: '2024-02-01', lines: [['8000', -1000], ['0500', 1000]] }] });
    const file = await uploadLedgerFile(ctx, { filename: 'a.xaf', bytes });
    await damage(file.documentId);
    await expect(previewLedgerImport(ctx, { documentId: file.documentId })).rejects.toMatchObject({ code: 'not_found', message: REFUSAL });
    await uploadLedgerFile(ctx, { filename: 'a.xaf', bytes });
    expect((await previewLedgerImport(ctx, { documentId: file.documentId })).documentId).toBe(file.documentId);
  });
});

describe('a missing or damaged file', () => {
  it.each([['missing', lose], ['damaged', damage]] as const)('%s: refuses to open, and the same upload repairs it', async (_, harm) => {
    const { ctx, administrationId } = await createTenant('Beschadigd herstel');
    const bytes = pdfBytes();
    const first = await uploadPurchaseDocument(ctx, { filename: 'bon.pdf', bytes });
    await harm(first.documentId!);
    await expect(readDocument(ctx, first.documentId!)).rejects.toMatchObject({ code: 'not_found', message: REFUSAL });
    session.ctx = ctx;
    for (const [route, id] of [[receiptRoute, first.id], [documentRoute, first.documentId!]] as const) {
      const answer = await route(new Request('http://localhost/'), { params: Promise.resolve({ id }) });
      expect([answer.status, await answer.text()]).toEqual([404, REFUSAL]);
    }

    // Other bytes are another file and repair nothing.
    await uploadPurchaseDocument(ctx, { filename: 'bon.pdf', bytes: pdfBytes() });
    await expect(readDocument(ctx, first.documentId!)).rejects.toMatchObject({ message: REFUSAL });

    const again = await uploadPurchaseDocument(ctx, { filename: 'nog een keer.pdf', bytes });
    expect(again).toMatchObject({ id: first.id, documentId: first.documentId, duplicate: true });
    expect(Buffer.from((await readDocument(ctx, first.documentId!)).bytes).equals(Buffer.from(bytes))).toBe(true);
    expect((await asOwner<{ n: number }>('select count(*)::int as n from documents where administration_id = $1', [administrationId])).rows[0]!.n).toBe(2);
    expect((await exported(ctx)).notices).toBeUndefined();
  });

  it('in S3-compatible storage: a key that is gone, not a refusal', async () => {
    const s3 = await startFakeS3('boeken');
    const storage = new S3Storage('boeken', { endpoint: s3.endpoint, region: 'eu-test-1', accessKeyId: 'test', secretAccessKey: 'test' });
    const key = storageKey('00000000-0000-7000-8000-000000000000', 'purchase', 'a'.repeat(64));
    const reason = () => storage.get(key).then(() => null, (e: unknown) => isFileLost(e));
    expect(await reason()).toBe(true);
    s3.refuses(() => true);
    expect(await reason()).toBe(false);
    await s3.close();
  });

  it('in S3-compatible storage: other bytes under the key are recognised, and the same upload repairs them', async () => {
    const s3 = await startFakeS3('boeken');
    const storage = new S3Storage('boeken', { endpoint: s3.endpoint, region: 'eu-test-1', accessKeyId: 'test', secretAccessKey: 'test' });
    const spies = [vi.spyOn(getStorage(), 'get').mockImplementation((key) => storage.get(key)), vi.spyOn(getStorage(), 'put').mockImplementation((key, file, type) => storage.put(key, file, type))];
    try {
      const { ctx } = await createTenant('Beschadigd in S3');
      const bytes = pdfBytes();
      const first = await uploadPurchaseDocument(ctx, { filename: 'bon.pdf', bytes });
      const [key] = s3.objects.keys();
      expect([s3.objects.size, Buffer.from((await readDocument(ctx, first.documentId!)).bytes).equals(Buffer.from(bytes))]).toEqual([1, true]);
      s3.objects.set(key!, Buffer.from('half a fi'));
      await expect(readDocument(ctx, first.documentId!)).rejects.toMatchObject({ code: 'not_found', message: REFUSAL });

      expect(await uploadPurchaseDocument(ctx, { filename: 'bon.pdf', bytes })).toMatchObject({ id: first.id, documentId: first.documentId, duplicate: true });
      expect([...s3.objects].map(([k, v]) => [k, v.equals(Buffer.from(bytes))])).toEqual([[key, true]]);
      expect(Buffer.from((await readDocument(ctx, first.documentId!)).bytes).equals(Buffer.from(bytes))).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await s3.close();
    }
  });
});
