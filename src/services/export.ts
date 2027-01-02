import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type DamagedFile, MISSING_PDFS_FILE, type MissingPdf, missingPdfNotices, missingPdfText } from '@/core/missing-pdfs';
import { APP_PRIVILEGES } from '@/db/app-privileges';
import { documents, entryDocuments } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { toCsv } from '@/lib/csv';
import { renderPdf } from '@/lib/pdf/render';
import { renderYearOverviewHtml } from '@/lib/pdf/year-overview-html';
import { consume } from '@/lib/rate-limit';
import { signDocumentUrl } from '@/lib/signed-url';
import { createZip, type ZipEntry } from '@/lib/zip';
import { auditfileName, buildAdministrationAuditfile } from './auditfile';
import { type Ctx, ServiceError } from './context';
import { documentWithUrlSchema, readStoredFile, storeDocument } from './documents';
import { getYearOverview, todayInNetherlands } from './reports';
import { mutate, parseInput, read, readSnapshot, requirePermission } from './run';
import { loadInvoicesWithoutPdf, makeMissingInvoicePdfs } from './sales-invoices';
import { userNames } from './user-names';

/**
 * Export (SPEC.md 9): every table of schema public as CSV from one snapshot, all documents as a zip, the year
 * overview as PDF, and the auditfile (XAF 4.0) of a fiscal year. The file is stored as a document of kind 'export' and returned with a download URL
 * that is valid for five minutes (PLAN.md 8). Everything is read as the app role inside the tenant
 * transaction, so RLS limits it to the active administration.
 */

export const EXPORT_KINDS = ['tables_csv', 'documents_zip', 'year_overview_pdf', 'auditfile_xaf'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export const requestExportInput = z
  .object({
    kind: z.enum(EXPORT_KINDS),
    year: z.number().int().min(1900).max(9999).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((v) => v.kind !== 'year_overview_pdf' || v.year !== undefined, { message: 'Een jaaroverzicht heeft een jaar nodig.', path: ['year'] })
  .refine((v) => v.kind !== 'auditfile_xaf' || v.year !== undefined, { message: 'Een auditfile heeft een boekjaar nodig.', path: ['year'] });

export const exportResultSchema = documentWithUrlSchema.extend({
  exportKind: z.enum(EXPORT_KINDS),
  fileCount: z.number().int().describe('Aantal bestanden in de zip (1 bij een pdf of auditfile).'),
  notices: z.array(z.string()).optional().describe('Wat je over dit bestand moet weten. Bij auditfile_xaf bijvoorbeeld dat het jaar nog niet is afgesloten; bij documents_zip van welke verkoopfacturen de pdf er niet in zit, en welke bestanden ontbreken omdat ze beschadigd zijn of niet meer in de opslag staan. Ontbreekt als er niets is.'),
});
export type ExportResult = z.infer<typeof exportResultSchema>;

/** Every table in schema public, from the privilege spec (the catalog test keeps it equal to the database). */
export const EXPORT_TABLES: readonly string[] = Object.keys(APP_PRIVILEGES).sort();

const ZIP = 'application/zip';

const CSV_NOTE =
  'UTF-8 met BOM, komma, CRLF. Een leeg veld is NULL, "" is lege tekst. Bedragen (*_cents) in centen, positief is debet. ' +
  'Tekst die als formule zou beginnen (=, +, -, @, tab) en geen getal is, kreeg een apostrof ervoor.';

/**
 * Left out: the hash of an invitation link, and stored answers, which hold links that work for a few minutes for
 * whoever has them. Neither is bookkeeping.
 */
const NOT_EXPORTED: Record<string, readonly string[]> = { invitations: ['token_hash'], idempotency_keys: ['response'] };

const USERS_NOTE = 'De naam bij elk gebruikers-id in de andere bestanden. Een leeg veld: die gebruiker bestaat niet meer.';

/** A column with the id of a user, in any table. */
const isUserColumn = (field: string) => field === 'user_id' || field.endsWith('_user_id');

/** The ids of users inside a json value: under a key such as `userId` or `created_by_user_id`, at any depth. */
function* userIdsIn(value: unknown): Generator<string> {
  if (value === null || typeof value !== 'object' || value instanceof Date) return;
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'string' && v && (isUserColumn(key) || /(^u|U)serId$/.test(key))) yield v;
    else yield* userIdsIn(v);
  }
}

/** One CSV per table, rows of the active administration only (RLS plus an explicit filter), and the names of the users in them. */
async function tablesCsv(tx: Tx): Promise<ZipEntry[]> {
  const counts: [string, number][] = [];
  const userIds = new Set<string>();
  const files: ZipEntry[] = [];
  for (const table of EXPORT_TABLES) {
    const column = table === 'administrations' ? 'id' : 'administration_id';
    const r = await tx.execute(sql`select * from ${sql.identifier(table)} where ${sql.identifier(column)} = app.current_administration_id() order by 1, 2`);
    const fields = (r as unknown as { fields: { name: string }[] }).fields.map((f) => f.name).filter((f) => !NOT_EXPORTED[table]?.includes(f));
    files.push({ name: `${table}.csv`, data: Buffer.from(toCsv(fields, r.rows.map((row) => fields.map((f) => (row as Record<string, unknown>)[f]))), 'utf8') });
    counts.push([table, r.rows.length]);
    for (const f of fields.filter(isUserColumn)) for (const row of r.rows) if (row[f]) userIds.add(String(row[f]));
    for (const row of r.rows) for (const f of fields) for (const id of userIdsIn(row[f])) userIds.add(id);
  }
  const ids = [...userIds].sort();
  const names = await userNames(tx, ids);
  files.push({ name: 'gebruikers.csv', data: Buffer.from(toCsv(['id', 'name'], ids.map((id) => [id, names.get(id) ?? null])), 'utf8') });
  // The index explains how to read the files (review finding 13): NULL, empty text, amounts, the guard.
  files.unshift({ name: 'tabellen.csv', data: Buffer.from(toCsv(['tabel', 'rijen', 'bestand', 'toelichting'], [...counts.map(([t, n]) => [t, n, `${t}.csv`, CSV_NOTE]), ['gebruikers', ids.length, 'gebruikers.csv', USERS_NOTE]]), 'utf8') });
  return files;
}

/** A file name that is safe inside a zip on every platform: no path separators, reserved or control characters. */
function safeName(s: string): string {
  const cleaned = [...s].map((c) => (c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? '_' : c)).join('');
  return cleaned.replace(/^\.+/, '_').slice(0, 120) || 'bestand';
}

interface DocRow {
  id: string;
  kind: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  salesInvoiceId: string | null;
  derivedFromDocumentId: string | null;
  createdAt: Date;
}

interface LinkRow extends Record<string, unknown> {
  document_id: string;
  manual_entry_id: string | null;
  bank_transaction_id: string | null;
  /** Of the booking and its reversal; none for what is not booked. */
  entry_nos: number[];
}

/** What the documents whose file is lost belong to: the numbers of their invoices and bookings. */
async function damagedFiles(ctx: Ctx, docs: readonly DocRow[]): Promise<DamagedFile[]> {
  if (docs.length === 0) return [];
  const owners = await read(ctx, (tx) =>
    tx.execute<{ id: string; invoice_numbers: string[]; entry_nos: number[] }>(sql`
      select d.id,
             array(select s.number from sales_invoices s where s.administration_id = d.administration_id and s.id = d.sales_invoice_id and s.number is not null
                   union
                   select p.invoice_number from purchase_documents p
                    where p.administration_id = d.administration_id and p.document_id in (d.id, d.derived_from_document_id) and p.invoice_number is not null
                    order by 1) as invoice_numbers,
             array(select e.entry_no::int from journal_entries e
                    where e.administration_id = d.administration_id
                      and (e.sales_invoice_id = d.sales_invoice_id
                           or e.purchase_document_id in (select p.id from purchase_documents p where p.administration_id = d.administration_id and p.document_id in (d.id, d.derived_from_document_id))
                           or e.manual_entry_id in (select l.manual_entry_id from entry_documents l where l.administration_id = d.administration_id and l.document_id = d.id)
                           or e.bank_transaction_id in (select l.bank_transaction_id from entry_documents l where l.administration_id = d.administration_id and l.document_id = d.id))
                    order by e.entry_no) as entry_nos
        from documents d
       where d.administration_id = ${ctx.administrationId} and ${inArray(sql`d.id`, docs.map((d) => d.id))}`),
  );
  return docs.map((d) => {
    const owner = owners.rows.find((o) => o.id === d.id);
    return { filename: d.originalFilename, kind: d.kind, storedOn: d.createdAt.toISOString().slice(0, 10), invoiceNumbers: owner?.invoice_numbers ?? [], entryNos: owner?.entry_nos ?? [] };
  });
}

/**
 * All documents of the administration except earlier exports, each under its kind, plus a manifest. An export that was
 * attached to a booking is evidence too. The manifest says which bookings a document was attached to (B238).
 * First the PDFs of final invoices that are not there yet are made; the notices and a text file name the invoices
 * whose PDF is not in the zip. A file that is missing or damaged in the storage is left out and named there and in the
 * manifest (B279).
 */
async function documentsZip(ctx: Ctx): Promise<{ files: ZipEntry[]; notices: string[] }> {
  const failed = await makeMissingInvoicePdfs(ctx);
  const { rows, links, withoutPdf } = await read(ctx, async (tx) => {
    const attached = tx.select({ id: entryDocuments.documentId }).from(entryDocuments).where(eq(entryDocuments.administrationId, ctx.administrationId));
    const rows: DocRow[] = await tx
      .select({
        id: documents.id,
        kind: documents.kind,
        originalFilename: documents.originalFilename,
        mimeType: documents.mimeType,
        sizeBytes: documents.sizeBytes,
        sha256: documents.sha256,
        storageKey: documents.storageKey,
        salesInvoiceId: documents.salesInvoiceId,
        derivedFromDocumentId: documents.derivedFromDocumentId,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(and(eq(documents.administrationId, ctx.administrationId), or(ne(documents.kind, 'export'), inArray(documents.id, attached))))
      .orderBy(asc(documents.createdAt), asc(documents.id));
    const links = await tx.execute<LinkRow>(sql`
      select d.document_id, d.manual_entry_id, d.bank_transaction_id,
             array(select e.entry_no::int from journal_entries e
                    where e.administration_id = d.administration_id and (e.manual_entry_id = d.manual_entry_id or e.bank_transaction_id = d.bank_transaction_id)
                    order by e.entry_no) as entry_nos
        from entry_documents d
       where d.administration_id = ${ctx.administrationId}
       order by d.id`);
    return { rows, links: links.rows, withoutPdf: await loadInvoicesWithoutPdf(tx, ctx) };
  });
  const files: ZipEntry[] = [];
  const manifest: unknown[][] = [];
  const lost: DocRow[] = [];
  for (const d of rows) {
    const bytes = await readStoredFile(d);
    const name = bytes && `documenten/${d.kind}/${d.createdAt.toISOString().slice(0, 10)}-${d.id.slice(-12)}-${safeName(d.originalFilename)}`;
    if (name) files.push({ name, data: bytes, modifiedAt: d.createdAt });
    else lost.push(d);
    const own = links.filter((l) => l.document_id === d.id);
    const list = (values: readonly (string | number | null)[]) => values.filter((v) => v !== null).join(' ') || null;
    manifest.push([d.id, d.kind, d.originalFilename, d.mimeType, d.sizeBytes, d.sha256, d.salesInvoiceId, d.derivedFromDocumentId, d.createdAt, name, list(own.map((l) => l.manual_entry_id)), list(own.map((l) => l.bank_transaction_id)), list(own.flatMap((l) => l.entry_nos)), name ? null : 'beschadigd of ontbreekt in de opslag']);
  }
  files.unshift({
    name: 'documenten.csv',
    data: Buffer.from(toCsv(['id', 'kind', 'original_filename', 'mime_type', 'size_bytes', 'sha256', 'sales_invoice_id', 'derived_from_document_id', 'created_at', 'bestand', 'manual_entry_ids', 'bank_transaction_ids', 'entry_nos', 'niet_in_zip'], manifest), 'utf8'),
  });
  const missing = withoutPdf.map(({ id, isImported, ...inv }): MissingPdf => ({ ...inv, reason: isImported ? 'imported' : failed.has(id) ? 'failed' : 'left' }));
  const damaged = await damagedFiles(ctx, lost);
  const text = missingPdfText(missing, damaged);
  if (text !== null) files.unshift({ name: MISSING_PDFS_FILE, data: Buffer.from(text, 'utf8') });
  return { files, notices: missingPdfNotices(missing, damaged) };
}

/** Jaaroverzicht as PDF: profit and loss, balance sheet per 31-12 and the VAT return per quarter. */
export async function renderYearOverviewPdf(ctx: Ctx, year: number): Promise<Uint8Array> {
  const overview = await getYearOverview(ctx, { year });
  return renderPdf(renderYearOverviewHtml({ ...overview, generatedOn: todayInNetherlands() }));
}

/**
 * Makes an export, stores it as a document of kind 'export' and returns it with a download URL that
 * is valid for five minutes. Every role may; the request is in the audit log.
 */
export async function requestExport(ctx: Ctx, input: z.input<typeof requestExportInput>): Promise<ExportResult> {
  const { idempotencyKey: key, ...q } = parseInput(requestExportInput, input);
  await requirePermission(ctx, 'export.request');
  const wait = consume('exportUser', ctx.userId);
  if (wait) throw new ServiceError('rate_limited', `Je hebt veel exports achter elkaar gemaakt. Probeer het over ${Math.ceil(wait / 60)} minuten opnieuw.`);
  const today = todayInNetherlands();
  // Work that does not need the transaction is done before it: the tables, files from storage, the PDF.
  let prepared: { files?: ZipEntry[]; notices?: string[]; pdf?: Uint8Array } = {};
  if (q.kind === 'tables_csv') prepared = { files: await readSnapshot(ctx, tablesCsv) };
  if (q.kind === 'documents_zip') prepared = await documentsZip(ctx);
  if (q.kind === 'year_overview_pdf') prepared = { pdf: await renderYearOverviewPdf(ctx, q.year!) };
  const stored = await mutate(ctx, { action: 'export.request', entityType: 'document', input: q, idempotencyKey: key }, async (tx) => {
    let file: { filename: string; mimeType: string; bytes: Uint8Array; count: number; notices?: string[] };
    if (q.kind === 'tables_csv') {
      const files = prepared.files!;
      file = { filename: `daelder-tabellen-${today}.zip`, mimeType: ZIP, bytes: createZip(files), count: files.length };
    } else if (q.kind === 'documents_zip') {
      const files = prepared.files!;
      file = { filename: `daelder-documenten-${today}.zip`, mimeType: ZIP, bytes: createZip(files), count: files.length, ...(prepared.notices!.length > 0 ? { notices: prepared.notices } : {}) };
    } else if (q.kind === 'auditfile_xaf') {
      const { xml, notices } = await buildAdministrationAuditfile(tx, ctx, q.year!);
      file = { filename: auditfileName(q.year!), mimeType: 'application/xml', bytes: Buffer.from(xml, 'utf8'), count: 1, notices };
    } else {
      file = { filename: `daelder-jaaroverzicht-${q.year}.pdf`, mimeType: 'application/pdf', bytes: prepared.pdf!, count: 1 };
    }
    const doc = await storeDocument(tx, ctx, { kind: 'export', filename: file.filename, mimeType: file.mimeType, bytes: file.bytes });
    return { result: { doc, count: file.count, ...(file.notices ? { notices: file.notices } : {}) }, entityId: doc.id, summary: { exportKind: q.kind, year: q.year ?? null, sizeBytes: doc.sizeBytes, fileCount: file.count } };
  });
  const signed = signDocumentUrl({ administrationId: ctx.administrationId, userId: ctx.userId, documentId: stored.doc.id, clientId: ctx.clientId });
  return { ...stored.doc, downloadUrl: signed.url, downloadUrlExpiresAt: signed.expiresAt, exportKind: q.kind, fileCount: stored.count, ...(stored.notices ? { notices: stored.notices } : {}) };
}
