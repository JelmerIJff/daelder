import '../helpers/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { ServiceError } from '../../src/services/context';
import { confirmLedgerImport, listLedgerImports, previewLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { accountId, asOwner, createTenant, inAppTransaction, vatCodeId } from '../helpers/db';
import { XAF_40, importAuditfile, suggestedMapping } from '../helpers/ledger-import';

// SPEC.md: for every service a test with two administrations that proves A reads and changes nothing of B.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let A: Tenant;
let B: Tenant;
let a: Awaited<ReturnType<typeof importAuditfile>>;
const code = (e: unknown) => (e instanceof ServiceError ? e.code : String(e));

beforeAll(async () => {
  A = await createTenant('XAF isolatie A');
  B = await createTenant('XAF isolatie B');
  a = await importAuditfile(A.ctx, XAF_40);
});

describe('ledger import isolation', () => {
  it('B cannot see or use the auditfile of A', async () => {
    expect(code(await previewLedgerImport(B.ctx, { documentId: a.preview.documentId }).catch((e: unknown) => e))).toBe('not_found');
    expect(code(await confirmLedgerImport(B.ctx, { documentId: a.preview.documentId, ...a.mapping }).catch((e: unknown) => e))).toBe('not_found');
    expect((await listLedgerImports(B.ctx)).items).toEqual([]);
    expect((await listLedgerImports(A.ctx)).items).toHaveLength(1);
  });

  it('B cannot map onto accounts or VAT codes of A', async () => {
    const preview = await uploadLedgerFile(B.ctx, { filename: 'b.xaf', bytes: XAF_40 });
    const own = suggestedMapping(preview);
    const foreignAccount = { ...own.accountMapping, '46150': { kind: 'existing' as const, ledgerAccountId: await accountId(A.administrationId, '4210') } };
    const e1 = await confirmLedgerImport(B.ctx, { documentId: preview.documentId, accountMapping: foreignAccount, vatCodeMapping: own.vatCodeMapping }).catch((e: unknown) => e);
    expect(code(e1)).toBe('validation');
    const xafI21 = preview.vatCodes.find((v) => v.suggestedVatCode === 'I21')!.xafId;
    const foreignVat = { ...own.vatCodeMapping, [xafI21]: await vatCodeId(A.administrationId, 'I21') };
    const e2 = await confirmLedgerImport(B.ctx, { documentId: preview.documentId, accountMapping: own.accountMapping, vatCodeMapping: foreignVat }).catch((e: unknown) => e);
    expect(code(e2)).toBe('validation');
    const n = await asOwner<{ n: number }>('select count(*)::int as n from journal_entries where administration_id = $1', [B.administrationId]);
    expect(n.rows[0]!.n).toBe(0);
  });

  it('the import of A does not block B: B imports the same year into its own books', async () => {
    const preview = await uploadLedgerFile(B.ctx, { filename: 'b.xaf', bytes: XAF_40 });
    expect(preview.blockers).toEqual([]);
    const result = await confirmLedgerImport(B.ctx, { documentId: preview.documentId, ...suggestedMapping(preview) });
    expect(result.entryCount).toBe(120);
    const perAdm = await asOwner<{ administration_id: string; n: number }>(
      'select administration_id, count(*)::int as n from journal_entries where ledger_import_id is not null and administration_id in ($1, $2) group by 1',
      [A.administrationId, B.administrationId],
    );
    expect(perAdm.rows.map((r) => r.n)).toEqual([121, 121]);
  });

  it('as the app role, an administration only sees its own imports and imported documents', async () => {
    let seen: { imports: string[]; docs: string[] } = { imports: [], docs: [] };
    const err = await inAppTransaction({ userId: B.userId, administrationId: B.administrationId }, async (c) => {
      const imports = await c.query<{ administration_id: string }>('select administration_id from ledger_imports');
      const docs = await c.query<{ administration_id: string }>('select administration_id from purchase_documents where is_imported');
      seen = { imports: imports.rows.map((r) => r.administration_id), docs: [...new Set(docs.rows.map((r) => r.administration_id))] };
    });
    expect(err).toBeUndefined();
    expect(seen).toEqual({ imports: [B.administrationId], docs: [B.administrationId] });
    // Entries of A's import cannot be written from B's context.
    const write = await inAppTransaction({ userId: B.userId, administrationId: B.administrationId }, async (c) => {
      await c.query(`insert into journal_entries (administration_id, entry_no, date, vat_date, description, source_type, ledger_import_id, created_via) values ($1, 99999, '2025-05-01', '2025-05-01', 'x', 'ledger_import', $2, 'ui')`, [
        A.administrationId,
        a.result.ledgerImportId,
      ]);
    });
    expect(write?.message).toMatch(/outside the active administration|row-level security/);
  });
});
