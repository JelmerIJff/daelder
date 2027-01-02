import { randomUUID } from 'node:crypto';
import { readFile, readdir, rm, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dropDatabase, ownerDb, pendingMigrations } from '../../src/db/admin';
import { restoreBackup, verifyBackup } from '../../src/db/backup';
import { updateDatabase } from '../../src/db/update';
import { LocalStorage } from '../../src/lib/storage';
import { SoftBrowser } from '../helpers/authenticator';
import { ensurePgTools, inDatabase } from '../helpers/pg-tools';
import { IMPORTED, type ReleaseFixture, importedView, releaseView, reworded } from '../helpers/release-fixture';
import { TEST_DATABASE, testRoleUrls } from '../helpers/urls';

// B93: after an update from any released version, also when versions are skipped, the figures, closed
// periods, documents, passkeys and MCP connections are the same. Every release has an invented
// installation in tests/fixtures/releases, made by its own code (scripts/release-fixture.ts).

const RELEASES = path.resolve(import.meta.dirname, '../fixtures/releases');
const versions = (await readdir(RELEASES)).sort();
const readFixture = async (version: string) => JSON.parse(reworded(await readFile(path.join(RELEASES, version, 'fixture.json'), 'utf8'))) as ReleaseFixture;
/** The versions whose installation also has an administration that started with an auditfile. */
const withAuditfile = new Set<string>();
for (const v of versions) if ((await readFixture(v)).imported) withAuditfile.add(v);
const DATABASE = `${TEST_DATABASE}_release`;
const urls = inDatabase(testRoleUrls(), DATABASE);

it('there is an installation of the current version, for the updates after it', async () => {
  const { version } = JSON.parse(await readFile(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')) as { version: string };
  expect(versions, 'Run pnpm release-fixture before you release this version').toContain(version);
});

it('at least one of them also has an administration that started with an auditfile', () => expect([...withAuditfile]).toContain('0.6.3'));

describe.each(versions)('updating from %s', (version) => {
  const folder = path.join(RELEASES, version);
  const saved = { ...process.env };
  let fixture: ReleaseFixture;
  let work: string;
  let storage: LocalStorage;
  let server: { url: string; close: () => Promise<void> };
  let closePools: () => Promise<void>;
  let outcome: Awaited<ReturnType<typeof updateDatabase>>;
  let before: Record<string, number>;
  let pending: Awaited<ReturnType<typeof pendingMigrations>>;

  /** Rows per table, so that an update that drops something shows. */
  async function counts(): Promise<Record<string, number>> {
    const c = new pg.Client({ connectionString: urls.superuserUrl.replace(/\/[^/]*$/, `/${DATABASE}`) });
    await c.connect();
    try {
      const tables = (await c.query<{ t: string }>(`select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('public', 'auth') order by 1`)).rows;
      const out: Record<string, number> = {};
      for (const { t } of tables) out[t] = (await c.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n;
      return out;
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    ensurePgTools();
    fixture = await readFixture(version);
    work = await mkdtemp(path.join(os.tmpdir(), 'daelder-release-'));
    storage = new LocalStorage(path.join(work, 'storage'));
    await dropDatabase(urls.superuserUrl, DATABASE);
    await restoreBackup({ from: path.join(folder, 'backup'), urls, storage });
    before = await counts();
    pending = await pendingMigrations(urls.ownerUrl);
    outcome = await updateDatabase({ ownerUrl: urls.ownerUrl, backupUrl: urls.backupUrl, backupDir: path.join(work, 'backups'), storageDir: path.join(work, 'storage'), storage: () => storage, log: () => undefined });

    // The app as it runs after the update, on the settings of that installation.
    // An address of its own per version: Better Auth keeps the keys of an address, and looks for new ones at most every 30 seconds.
    const internal = `http://127.0.0.1:${14700 + versions.indexOf(version) * 100 + Number(process.env.VITEST_POOL_ID ?? 1)}`;
    Object.assign(process.env, {
      DATABASE_APP_URL: urls.appUrl, DATABASE_AUTH_URL: urls.authUrl, DATABASE_OWNER_URL: urls.ownerUrl,
      APP_URL: fixture.appUrl, INTERNAL_APP_URL: internal, BETTER_AUTH_SECRET: fixture.authSecret, STORAGE_DRIVER: 'local', STORAGE_DIR: path.join(work, 'storage'),
    });
    vi.resetModules();
    ({ closePools } = await import('../../src/db/pools'));
    await closePools();
    server = await (await import('../helpers/http-server')).startAppServer(internal);
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await closePools?.();
    process.env = saved;
    await dropDatabase(urls.superuserUrl, DATABASE);
    await rm(work, { recursive: true, force: true });
  });

  const ctx = () => ({ userId: fixture.userId, administrationId: fixture.administrationId, source: 'ui' as const, requestId: randomUUID() });

  it('makes a backup first when there is something to migrate', async () => {
    expect(await pendingMigrations(urls.ownerUrl)).toBeNull();
    expect(outcome.failed).toBeNull();
    if (!pending) return expect(outcome.backup).toBeNull();
    expect((await verifyBackup(outcome.backup!)).beforeMigration).toEqual(pending);
    expect(pending.from).toBe(fixture.migration);
  });

  it('keeps every row, the figures and the closed periods', async () => {
    const after = await counts();
    // 0056 gives every administration six standard VAT codes (B285, B286), next to the ones that were there.
    const addedCodes = fixture.migration.slice(0, 4) < '0056' ? 6 * before['public.administrations']! : 0;
    for (const [table, n] of Object.entries(before)) expect([table, after[table]]).toEqual([table, table === 'public.vat_codes' ? n + addedCodes : n]);
    const reports = await import('../../src/services/reports');
    const closing = await import('../../src/services/closing');
    // A later version may show more, but everything the old one showed is still there and the same.
    expect(await releaseView(ctx(), { ...reports, ...closing })).toMatchObject(fixture.expected as object);
  });

  it('keeps the documents readable', async () => {
    const { listPurchaseDocuments } = await import('../../src/services/purchases');
    expect((await listPurchaseDocuments(ctx())).items.map((d) => d.status).sort()).toHaveLength(2);
    const manifest = await verifyBackup(path.join(folder, 'backup'));
    for (const d of manifest.documents) expect((await storage.get(d.key)).length).toBeGreaterThan(0);
  });

  it('the passkey still signs in', async () => {
    const browser = new SoftBrowser(fixture.appUrl, server.url);
    expect((await browser.signIn(fixture.passkey)).status).toBe(200);
    expect((await browser.session())?.user.id).toBe(fixture.userId);
  });

  it('the MCP connection still works, without a new consent', async () => {
    const res = await fetch(`${server.url}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: fixture.mcp.refreshToken, client_id: fixture.mcp.clientId, resource: `${fixture.appUrl}/mcp` }).toString(),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const client = new Client({ name: 'daelder-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${(JSON.parse(text) as { access_token: string }).access_token}` } } }));
    const result = await client.callTool({ name: 'get_balance_sheet', arguments: { date: '2025-12-31' } });
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject((fixture.expected as Record<string, object>)['balance 2025']!);
    await client.close();
  });

  // Books that started with an auditfile over a part of 2025 (importedFile): the update leaves them as they were, and the
  // rules for imported periods of this version hold for them.
  describe.runIf(withAuditfile.has(version))('the administration that started with an auditfile', () => {
    const Q1 = { year: 2025, quarter: 1 };
    const Q4 = { year: 2025, quarter: 4 };
    const other = () => ({ userId: fixture.imported!.userId, administrationId: fixture.imported!.administrationId, source: 'ui' as const, requestId: randomUUID() });
    const services = async () => ({
      ...(await import('../../src/services/reports')),
      ...(await import('../../src/services/closing')),
      ...(await import('../../src/services/bank')),
      ...(await import('../../src/services/bank-round')),
    });
    const [inside, after] = IMPORTED.bank;

    it('has the same quarters, VAT, balance sheet and bank transactions', async () => {
      const expected = structuredClone(fixture.imported!.expected) as { bank: { items: { bookingDate: string; status: string }[] } };
      // The one rule that gives an existing row another answer: a transaction from before the first day that takes entries (B271).
      for (const t of expected.bank.items) if (t.bookingDate <= IMPORTED.to) t.status = 'before_start';
      expect(await importedView(other(), await services())).toMatchObject(expected);
    });

    it('only its owner can open it', async () => {
      const { getBalanceSheet } = await services();
      await expect(getBalanceSheet({ ...other(), userId: fixture.userId }, { date: '2025-12-31' })).rejects.toMatchObject({ code: 'forbidden' });
    });

    it('knows per quarter who files the return, and names VAT of its own in an imported one', async () => {
      const { getPeriodStatus, getVatQuarter } = await services();
      const status = await getPeriodStatus(other(), { year: 2025 });
      expect(status.quarters.map((q) => q.state)).toEqual(['imported', 'imported', 'imported', 'open']);
      expect(status.quartersToClose).toEqual([4]);
      const { earlyVat } = fixture.imported!;
      const own = 'refused' in earlyVat ? null : expect.objectContaining({ count: 1, netVatCents: earlyVat.netVatCents, handled: null });
      const q1 = await getVatQuarter(other(), Q1);
      expect(q1).toMatchObject({ state: 'imported', canClose: false });
      expect(q1.ownVatNotDeclared).toEqual(own);
      expect(status.warnings).toEqual(q1.ownVatNotDeclared ? [`Kwartaal 1: ${q1.ownVatNotDeclared.message}`] : []);
    });

    it('leaves the bank transaction inside the imported period out of every count', async () => {
      const { getBankRound, getDashboard, getWorkCounts, listBankAccounts, listBankTransactions } = await services();
      const dates = async (status: 'before_start' | 'unprocessed') => (await listBankTransactions(other(), { status })).items.map((t) => t.bookingDate);
      expect([await dates('before_start'), await dates('unprocessed')]).toEqual([[inside.date], [after.date]]);
      expect((await listBankAccounts(other())).items.map((a) => a.unprocessedCount)).toEqual([1]);
      expect((await getBankRound(other())).items.map((a) => a.unprocessedCount)).toEqual([1]);
      expect((await getDashboard(other())).bank.unprocessedCount).toBe(1);
      expect((await getWorkCounts(other())).unprocessedCount).toBe(1);
    });

    it('closes the quarter in which the auditfile ends with the figures of its imported days', async () => {
      const { bookBankTransaction, closeVatQuarter, getVatQuarter, listBankTransactions } = await services();
      expect(await getVatQuarter(other(), Q4)).toMatchObject({ state: 'open', canClose: false, blockers: { unprocessedBankTransactions: 1 } });
      const [open] = (await listBankTransactions(other(), { status: 'unprocessed' })).items;
      await bookBankTransaction(other(), { id: open!.id, booking: { type: 'private' } });

      const sales = IMPORTED.sales.filter((t) => t.date >= '2025-10-01').reduce((sum, t) => sum + t.netCents, 0);
      const vat = (sales * 21) / 100;
      const quarter = await getVatQuarter(other(), Q4);
      expect(quarter).toMatchObject({ canClose: true, prior: { through: IMPORTED.to, proposal: true, source: 'auditfile', due5aCents: vat, input5bCents: 0, warning: null } });
      expect(quarter.prior!.rubrics).toMatchObject({ '1a': { baseCents: sales, vatCents: vat } });
      await expect(closeVatQuarter(other(), Q4)).rejects.toMatchObject({ code: 'validation' });
      // The booked purchase of after the auditfile: EUR 21,00 of VAT.
      expect(await closeVatQuarter(other(), { ...Q4, prior: quarter.prior!.rubrics })).toMatchObject({
        state: 'closed',
        prior: { through: IMPORTED.to, proposal: false, source: 'auditfile', due5aCents: vat },
        vatReturn: { rubrics: { '1a': { exact: { baseCents: sales, vatCents: vat } } }, total: { exactCents: vat - 2100 } },
      });
    });

    it('closes the year, and its owner can have it reopened', async () => {
      const { closeFiscalYear, getPeriodStatus, getVatQuarter } = await services();
      const { reopenPeriod } = await import('../../src/services/reopen');
      const { resultCents } = (fixture.imported!.expected as { balance: { resultCents: number } }).balance;
      // Rounding the return is the only booking on the result since.
      const rounding = (await getVatQuarter(other(), Q4)).roundingCents!;
      expect(await closeFiscalYear(other(), { year: 2025 })).toMatchObject({ year: 2025, resultCents: resultCents - rounding });
      const { db, close } = ownerDb(urls.ownerUrl);
      try {
        const report = await reopenPeriod(db, { administrationId: fixture.imported!.administrationId, email: fixture.imported!.email, reason: 'Vergeten bon', target: { kind: 'year', year: 2025 } }, { confirm: true });
        expect(report).toMatchObject({ confirmed: true, kind: 'year' });
      } finally {
        await close();
      }
      const status = await getPeriodStatus(other(), { year: 2025 });
      expect(status).toMatchObject({ yearClosed: null, reopenings: [{ kind: 'year', reason: 'Vergeten bon' }] });
      expect(status.quarters.map((q) => q.state)).toEqual(['imported', 'imported', 'imported', 'closed']);
    });
  });
});
