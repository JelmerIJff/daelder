import { verifyUploadUrl } from '@/lib/upload-url';
import { newRequestId, ServiceError } from '@/services/context';
import { MAX_UPLOAD_BYTES, uploadPurchaseDocument } from '@/services/purchases';

export const dynamic = 'force-dynamic';

/**
 * Upload through a one-time URL from request_document_upload: signed, 15 minutes valid, membership
 * checked again. The nonce is the idempotency key, so the URL accepts one file.
 */
export async function POST(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const claims = verifyUploadUrl(params);
  if (!claims) return Response.json({ error: 'Link ongeldig of verlopen' }, { status: 403 });
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_UPLOAD_BYTES) return Response.json({ error: 'Het bestand is groter dan 20 MB.' }, { status: 413 });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_UPLOAD_BYTES) return Response.json({ error: 'Het bestand is groter dan 20 MB.' }, { status: 413 });
  const filename = (params.get('filename') ?? 'upload').slice(0, 255) || 'upload';
  try {
    const doc = await uploadPurchaseDocument(
      { userId: claims.userId, administrationId: claims.administrationId, source: 'mcp', clientId: claims.clientId || undefined, requestId: newRequestId() },
      { filename, bytes, idempotencyKey: `upload-url:${claims.nonce}` },
    );
    return Response.json(doc, { status: doc.duplicate ? 200 : 201 });
  } catch (e) {
    if (e instanceof ServiceError) {
      const status = e.code === 'validation' ? 400 : e.code === 'conflict' ? 409 : e.code === 'not_found' ? 404 : 403;
      return Response.json({ error: e.message }, { status });
    }
    throw e;
  }
}
