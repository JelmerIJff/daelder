import { type SoftPasskey } from './authenticator';
import { miniXaf } from './mini-xaf';

/**
 * An invented installation of a released version (tests/fixtures/releases/<version>), made by
 * scripts/release-fixture.ts with the code of that release. `backup/` is a backup as that version made it.
 */
export interface ReleaseFixture {
  version: string;
  /** The last migration of that version. */
  migration: string;
  appUrl: string;
  /** Invented; the signing keys in the database are encrypted with it. */
  authSecret: string;
  userId: string;
  administrationId: string;
  passkey: SoftPasskey;
  /** An MCP connection made through the real OAuth flow, valid until 2099. */
  mcp: { clientId: string; refreshToken: string };
  /** What the release itself answered, see releaseView(). */
  expected: unknown;
  /** A second administration, which started with an auditfile. Older fixtures do not have it. */
  imported?: ImportedFixture;
}

/**
 * Books that started with an auditfile over a part of 2025 that begins and ends inside a quarter (importedFile). Nothing
 * in them is closed. The owner is a user of their own, without a passkey; the passkey user is no member.
 */
export interface ImportedFixture {
  userId: string;
  email: string;
  administrationId: string;
  /** The booking with VAT dated before the auditfile, or why that version refused it. */
  earlyVat: { date: string; netVatCents: number } | { refused: string };
  /** What the release itself answered, see importedView(). */
  expected: unknown;
}

/** The period of the auditfile, and the bank transactions inside and after it. Invented amounts. */
export const IMPORTED = {
  from: '2025-02-01',
  to: '2025-11-30',
  /** Sales with 21% VAT in the auditfile: the first two in quarters that it ends, the others in the quarter it ends in. */
  sales: [{ date: '2025-03-12', netCents: 40000 }, { date: '2025-08-20', netCents: 25000 }, { date: '2025-10-07', netCents: 30000 }, { date: '2025-11-18', netCents: 15000 }],
  bank: [{ date: '2025-10-08', amountCents: -1815, name: 'Kwekerij', description: 'Plantgoed' }, { date: '2025-12-09', amountCents: -2420, name: 'Gereedschapshandel', description: 'Snoeischaar' }],
  earlyVat: { date: '2025-01-15', costsCents: 10000, vatCents: 2100 },
  purchaseDate: '2025-12-05',
} as const;

const vatOf = (netCents: number) => (netCents * 21) / 100;

/** The auditfile itself. Every amount is a whole number of cents, also its VAT. */
export const importedFile = (): Uint8Array =>
  miniXaf({
    startDate: IMPORTED.from,
    endDate: IMPORTED.to,
    vat: true,
    opening: [['1600', -60000], ['0500', 60000]],
    txs: IMPORTED.sales.map(({ date, netCents }) => ({ date, lines: [['0500', netCents + vatOf(netCents)], ['8000', -netCents, undefined, 'BTW1'], ['1500', -vatOf(netCents)]] })),
  });

type Reports = Pick<typeof import('../../src/services/reports'), 'getVatReport' | 'getBalanceSheet' | 'getProfitAndLoss'>;
type Closing = Pick<typeof import('../../src/services/closing'), 'listVatReturns' | 'listFiscalYearClosings' | 'listPeriodLocks'>;
type ImportedReports = Pick<typeof import('../../src/services/reports'), 'getPeriodStatus' | 'getVatReport' | 'getBalanceSheet'>;
type Bank = Pick<typeof import('../../src/services/bank'), 'listBankTransactions'>;
type Ctx = import('../../src/services/context').Ctx;

/** The figures, closed periods and drill-down that must be the same after an update. */
export async function releaseView(ctx: Ctx, services: Reports & Closing): Promise<unknown> {
  const out: Record<string, unknown> = {
    vatReturns: await services.listVatReturns(ctx),
    closings: await services.listFiscalYearClosings(ctx),
    locks: await services.listPeriodLocks(ctx),
  };
  for (const year of [2025, 2026]) {
    out[`vat ${year}`] = await services.getVatReport(ctx, { year });
    out[`balance ${year}`] = await services.getBalanceSheet(ctx, { date: `${year}-12-31` });
    out[`result ${year}`] = await services.getProfitAndLoss(ctx, { from: `${year}-01-01`, to: `${year}-12-31` } as never);
  }
  return JSON.parse(JSON.stringify(out));
}

/** The same for the administration that started with an auditfile: its quarters, VAT, balance sheet and bank transactions. */
export async function importedView(ctx: Ctx, services: ImportedReports & Bank): Promise<unknown> {
  return JSON.parse(
    JSON.stringify({
      periods: await services.getPeriodStatus(ctx, { year: 2025 }),
      vat: await services.getVatReport(ctx, { year: 2025 }),
      balance: await services.getBalanceSheet(ctx, { date: '2025-12-31' }),
      bank: await services.listBankTransactions(ctx),
    }),
  );
}

/** The json of a fixture with the texts that a later version changed as they are now, so that the rest stays compared. */
export const reworded = (json: string): string => json.replaceAll('zitten niet in de app (O7). Controleer', 'zitten niet in de app. Controleer');
