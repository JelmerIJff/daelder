import type { Metadata } from 'next';
import { hasPrivateBooking } from '@/core/legal-form-profiles';
import { allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { listPeople } from '@/services/advances';
import { type BankTransaction, getBankTransaction, listBankAccounts, listBankTransactions } from '@/services/bank';
import { type Ctx, ServiceError } from '@/services/context';
import { getLegalFormProfile } from '@/services/legal-form';
import { listPartners } from '@/services/partners';
import { getVatPeriod } from '@/services/vat-period';
import { ProcessFlow } from './process-flow';

export const metadata: Metadata = { title: 'Bank verwerken' };

/** The transaction that a link asks for; null when it is not there (any more) or already processed. */
async function linkedTransaction(ctx: Ctx, id: string | string[] | undefined): Promise<BankTransaction | null> {
  if (typeof id !== 'string') return null;
  try {
    const t = await getBankTransaction(ctx, id);
    return t.status === 'unprocessed' ? t : null;
  } catch (e) {
    if (e instanceof ServiceError && (e.code === 'not_found' || e.code === 'validation')) return null;
    throw e;
  }
}

export default async function VerwerkenPage({ searchParams }: { searchParams: Promise<{ transactie?: string | string[] }> }) {
  const ctx = await requireSessionCtx();
  const [linked, list, accounts, ledger, vatCodes, profile, vatPeriod, partners, people] = await Promise.all([
    linkedTransaction(ctx, (await searchParams).transactie),
    listBankTransactions(ctx, { status: 'unprocessed', limit: 100 }),
    listBankAccounts(ctx),
    allLedgerAccounts(ctx),
    allVatCodes(ctx),
    getLegalFormProfile(ctx),
    getVatPeriod(ctx),
    listPartners(ctx),
    listPeople(ctx),
  ]);
  const bankLedgerIds = new Set(accounts.items.map((a) => a.ledgerAccountId));
  const BLOCKED = new Set(['debtors', 'creditors', 'vat_payable', 'vat_receivable', 'advances_payable']);
  const direct = ledger.filter((a) => !a.archived && !bankLedgerIds.has(a.id) && !(a.systemRole && BLOCKED.has(a.systemRole)));
  return (
    <ProcessFlow
      initial={linked && !list.items.some((t) => t.id === linked.id) ? { ...list, items: [linked, ...list.items] } : list}
      linkedId={linked?.id ?? null}
      words={profile.words}
      withVat={vatPeriod !== 'none'}
      canBookPrivate={hasPrivateBooking(profile)}
      partners={partners.items.map((p) => ({ id: p.id, position: p.position, name: p.name }))}
      people={people}
      ledgerAccounts={direct.map((a) => ({ id: a.id, code: a.code, name: a.name, defaultVatCodeId: a.defaultVatCodeId }))}
      vatCodes={vatCodes.filter((v) => !v.archived).map((v) => ({ id: v.id, code: v.code, name: v.name, direction: v.direction }))}
    />
  );
}
