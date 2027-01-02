import '../helpers/storage';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { readDocument } from '../../src/services/documents';
import { requestExport } from '../../src/services/export';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { createProduct } from '../../src/services/products';
import { accountId, asOwner, createTenant, createUser, ownerUrl, vatCodeId } from '../helpers/db';
import { parseCsv, readZip } from '../helpers/zip';

// The export of every table as CSV: the names of the users in it, and one moment for all tables. Invented data only.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const product = async (T: Tenant, name: string) => createProduct(T.ctx, { name, unitPriceCents: 100, vatCodeId: await vatCodeId(T.administrationId, 'V21'), revenueAccountId: await accountId(T.administrationId, '8000') });

async function tables(T: Tenant) {
  const files = readZip((await readDocument(T.ctx, (await requestExport(T.ctx, { kind: 'tables_csv' })).id)).bytes);
  return { files, rowsOf: (name: string) => parseCsv(files.get(`${name}.csv`)!.toString('utf8')).rows };
}

describe('gebruikers.csv', () => {
  it('has the name of everybody in the other files, without an address, and nobody else', async () => {
    const [T, Other] = [await createTenant('Anneke Export'), await createTenant('Iemand Anders')];
    const member = await createUser('Bram Boekhouder');
    await asOwner(`insert into memberships (administration_id, user_id, role) values ($1, $2, 'viewer')`, [T.administrationId, member]);
    const costs = await accountId(T.administrationId, '4200');
    const entry = await createManualEntryDraft(T.ctx, { date: '2026-05-01', description: 'Boeking', lines: [{ ledgerAccountId: costs, amountCents: 100 }, { ledgerAccountId: costs, amountCents: -100 }] });
    await postManualEntry(T.ctx, { id: entry.id });
    // Somebody who is gone keeps the id, without a name.
    await asOwner(`insert into audit_log (administration_id, actor_user_id, source, action, entity_type, summary, request_id) values ($1, 'user_weg', 'ui', 'test', 'test', '{}', gen_random_uuid())`, [T.administrationId]);

    const { files, rowsOf } = await tables(T);
    expect(parseCsv(files.get('gebruikers.csv')!.toString('utf8')).header).toEqual(['id', 'name']);
    expect(rowsOf('gebruikers')).toEqual([[T.userId, 'Anneke Export'], [member, 'Bram Boekhouder'], ['user_weg', '']].sort(([a], [b]) => (a! < b! ? -1 : 1)));
    expect(files.get('gebruikers.csv')!.toString('utf8')).not.toMatch(/@/);
    expect(rowsOf('gebruikers').map(([id]) => id)).not.toContain(Other.userId);
    expect(rowsOf('tabellen').find(([table]) => table === 'gebruikers')).toEqual(['gebruikers', '3', 'gebruikers.csv', expect.stringContaining('gebruikers-id')]);
  });
});

describe('one snapshot', () => {
  it('has nothing that was booked while the export was reading', async () => {
    const T = await createTenant('Momentopname');
    await product(T, 'Ervoor');
    const blocker = new pg.Client({ connectionString: ownerUrl() });
    await blocker.connect();
    try {
      // The export reads the tables by name, so it waits here before it comes to products.
      await blocker.query('begin');
      await blocker.query('lock table invoice_email_texts in access exclusive mode');
      const waiting = tables(T);
      waiting.catch(() => undefined);
      // Only an export has read booking_rules in the same transaction.
      const stopped = `select count(distinct w.pid)::int as n from pg_locks w join pg_locks h on h.pid = w.pid and h.granted and h.relation = 'booking_rules'::regclass
                        where not w.granted and w.relation = 'invoice_email_texts'::regclass`;
      await expect.poll(async () => (await asOwner<{ n: number }>(stopped)).rows[0]!.n, { timeout: 20_000 }).toBeGreaterThan(0);
      await product(T, 'Ertussen');
      await blocker.query('commit');
      const text = (await waiting).files.get('products.csv')!.toString('utf8');
      expect([text.includes('Ervoor'), text.includes('Ertussen')]).toEqual([true, false]);
    } finally {
      await blocker.end();
    }
    expect((await tables(T)).files.get('products.csv')!.toString('utf8')).toContain('Ertussen');
  });
});
