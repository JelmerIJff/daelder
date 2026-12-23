import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { allLedgerAccounts, allVatCodes } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { listBankAccounts, listBankTransactions } from '@/services/bank';
import { ProcessFlow } from './process-flow';

export const metadata: Metadata = { title: 'Bank verwerken' };

export default async function VerwerkenPage() {
  const ctx = await requireSessionCtx();
  const [list, accounts, ledger, vatCodes] = await Promise.all([
    listBankTransactions(ctx, { status: 'unprocessed', limit: 100 }),
    listBankAccounts(ctx),
    allLedgerAccounts(ctx),
    allVatCodes(ctx),
  ]);
  const bankLedgerIds = new Set(accounts.items.map((a) => a.ledgerAccountId));
  const BLOCKED = new Set(['debtors', 'creditors', 'vat_payable', 'vat_receivable']);
  const direct = ledger.filter((a) => !a.archived && !bankLedgerIds.has(a.id) && !(a.systemRole && BLOCKED.has(a.systemRole)));
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Bank verwerken" description="Boek transacties met het toetsenbord. De oudste onverwerkte transactie staat bovenaan." />
      <ProcessFlow
        initial={list}
        ledgerAccounts={direct.map((a) => ({ id: a.id, code: a.code, name: a.name, defaultVatCodeId: a.defaultVatCodeId }))}
        vatCodes={vatCodes.filter((v) => !v.archived).map((v) => ({ id: v.id, code: v.code, name: v.name, direction: v.direction }))}
      />
    </div>
  );
}
