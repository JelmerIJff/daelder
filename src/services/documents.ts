import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { OFFICE_EXTENSIONS } from '@/core/office-file';
import { administrations, documents } from '@/db/schema/public';
import { type Tx } from '@/db/types';
import { signDocumentUrl } from '@/lib/signed-url';
import { getStorage, isFileLost, storageKey } from '@/lib/storage';
import { type Ctx, ServiceError, notFound } from './context';
import { parseInput, read } from './run';

export type DocumentKind = 'purchase' | 'sales_pdf' | 'bank_file' | 'ledger_file' | 'logo' | 'export' | 'attachment';

export const documentSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  originalFilename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  sha256: z.string(),
  salesInvoiceId: z.uuid().nullable(),
  createdAt: z.string(),
});
export type DocumentMeta = z.infer<typeof documentSchema>;

export const documentWithUrlSchema = documentSchema.extend({ downloadUrl: z.url(), downloadUrlExpiresAt: z.string() });

const columns = {
  id: documents.id,
  kind: documents.kind,
  originalFilename: documents.originalFilename,
  mimeType: documents.mimeType,
  sizeBytes: documents.sizeBytes,
  sha256: documents.sha256,
  salesInvoiceId: documents.salesInvoiceId,
  createdAt: documents.createdAt,
  storageKey: documents.storageKey,
};

const EXTENSIONS: ReadonlyMap<string, string> = new Map(Object.entries({ 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/heic': 'heic', 'image/webp': 'webp', 'text/csv': 'csv', 'application/xml': 'xml', 'text/xml': 'xml', 'application/zip': 'zip', ...OFFICE_EXTENSIONS }));

function toDto(r: { createdAt: Date; storageKey: string } & Omit<DocumentMeta, 'createdAt'>): DocumentMeta {
  const { storageKey: _key, createdAt, ...rest } = r;
  return { ...rest, createdAt: createdAt.toISOString() };
}

const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The bytes of a stored file, or null when it is missing or is not the file that was stored (B279). */
export async function readStoredFile(file: { storageKey: string; sha256: string }): Promise<Uint8Array | null> {
  try {
    const bytes = await getStorage().get(file.storageKey);
    return sha256Of(bytes) === file.sha256 ? bytes : null;
  } catch (e) {
    if (isFileLost(e)) return null;
    throw e;
  }
}

/** What the app makes itself cannot be uploaded: an export is made again, the pdf of a sales invoice is made once. */
export function damagedFile(kind: string): ServiceError {
  if (kind === 'export') return new ServiceError('not_found', 'Deze export is beschadigd of ontbreekt in de opslag. Maak hem opnieuw bij Rapporten, Export.');
  const advice = kind === 'sales_pdf' ? 'Zet het terug uit een backup.' : 'Upload het opnieuw, of zet het terug uit een backup.';
  return new ServiceError('not_found', `Dit bestand is beschadigd of ontbreekt in de opslag. ${advice}`);
}

/**
 * Stores bytes under the administration's prefix and records the document, inside the caller's
 * transaction. Content-addressed: the same bytes give the same document, and repair its file when that is missing or
 * damaged (B279). A rolled back transaction
 * leaves at most an unreferenced file. An administration that is being deleted gets no file any more: its files
 * are removed right after its rows, and nobody would look for a later one.
 */
export async function storeDocument(
  tx: Tx,
  ctx: Ctx,
  input: { kind: DocumentKind; filename: string; mimeType: string; bytes: Uint8Array; salesInvoiceId?: string | null; derivedFromDocumentId?: string | null },
): Promise<DocumentMeta> {
  const sha256 = sha256Of(input.bytes);
  const [existing] = await tx.select(columns).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.sha256, sha256)));
  if (existing && (await readStoredFile(existing))) return toDto(existing);
  const [present] = await tx.select({ id: administrations.id }).from(administrations).where(eq(administrations.id, ctx.administrationId)).for('key share');
  if (!present) throw notFound('Administratie');
  if (existing) {
    await getStorage().put(existing.storageKey, input.bytes, existing.mimeType);
    return toDto(existing);
  }
  const key = storageKey(ctx.administrationId, input.kind, sha256, EXTENSIONS.get(input.mimeType));
  await getStorage().put(key, input.bytes, input.mimeType);
  const [row] = await tx
    .insert(documents)
    .values({
      administrationId: ctx.administrationId,
      storageKey: key,
      originalFilename: input.filename.slice(0, 255),
      mimeType: input.mimeType,
      sizeBytes: input.bytes.byteLength,
      sha256,
      kind: input.kind,
      salesInvoiceId: input.salesInvoiceId ?? null,
      derivedFromDocumentId: input.derivedFromDocumentId ?? null,
      uploadedByUserId: ctx.userId,
      uploadedVia: ctx.source,
    })
    .returning(columns);
  if (!row) throw new Error('document insert returned nothing');
  return toDto(row);
}

/** Metadata plus a download URL that is valid for five minutes. */
export async function getDocument(ctx: Ctx, id: string): Promise<z.infer<typeof documentWithUrlSchema>> {
  const did = parseInput(z.uuid(), id);
  const meta = await read(ctx, async (tx) => {
    const [row] = await tx.select(columns).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.id, did)));
    if (!row) throw notFound('Document');
    return toDto(row);
  });
  const signed = signDocumentUrl({ administrationId: ctx.administrationId, userId: ctx.userId, documentId: meta.id, clientId: ctx.clientId });
  return { ...meta, downloadUrl: signed.url, downloadUrlExpiresAt: signed.expiresAt };
}

/** The document and its bytes; refuses when the file is missing or damaged. */
export async function readDocument(ctx: Ctx, id: string): Promise<{ meta: DocumentMeta; bytes: Uint8Array }> {
  const did = parseInput(z.uuid(), id);
  const row = await read(ctx, async (tx) => {
    const [r] = await tx.select(columns).from(documents).where(and(eq(documents.administrationId, ctx.administrationId), eq(documents.id, did)));
    if (!r) throw notFound('Document');
    return r;
  });
  const bytes = await readStoredFile(row);
  if (!bytes) throw damagedFile(row.kind);
  return { meta: toDto(row), bytes };
}
