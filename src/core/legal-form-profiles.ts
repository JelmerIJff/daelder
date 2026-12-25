import { type AccountType, type LedgerAccountDef, SHARED_CHART, type SystemRole } from './ledger-chart';
import { type LegalForm } from './legal-forms';

/**
 * What differs per legal form (PLAN.md fase 9): the equity part of the chart of accounts, where a private
 * booking goes, where the result goes when a year is closed, and the words on the screen. This is the only
 * place that knows which legal form does what; other code asks the profile of the administration.
 */
export interface LegalFormProfile {
  /** The equity accounts. Exactly one has the role `equity`: the result of a closed year goes there. */
  equityAccounts: readonly LedgerAccountDef[];
  /** Whether an equity account that the user adds (or an import creates) goes to 0 when a year is closed. */
  ownEquityClosesAtYearEnd: boolean;
  /** The accounts of a private booking, by role; null when the legal form has no owner to book it on. */
  privateBooking: { deposits: SystemRole; withdrawals: SystemRole } | null;
  /** Where the equity of an audit file goes: RGS prefixes (longest wins) and names, to codes of equityAccounts. */
  xafEquity: { rgs: readonly (readonly [prefix: string, code: string])[]; names: readonly (readonly [RegExp, code: string])[] };
  words: LegalFormWords;
}

/** Plain strings, so a page can hand them to a client component. */
export interface LegalFormWords {
  /** The buyer on a purchase document, in the instructions for reading it. */
  buyer: string;
  /** The private booking as a button or label, and inside a sentence. */
  private: string;
  privateInline: string;
  privatePaid: string;
  privatePayment: string;
  privateRuleHint: string;
  /** Heading of the equity side of the balance sheet. */
  equity: string;
  equityInline: string;
  /** What closing a year does, as a sentence, and the description of that journal line. */
  closingExplanation: string;
  closingLine: string;
  /** For the descriptions of the MCP tools. */
  mcp: { privateBooking: string; privatePayment: string; equityAccounts: string };
}

const SOLE_PROPRIETORSHIP: LegalFormProfile = {
  equityAccounts: [
    { code: '0500', name: 'Eigen vermogen', type: 'equity', systemRole: 'equity', defaultVatCode: null, closesAtYearEnd: false },
    { code: '0510', name: 'Privéstortingen', type: 'equity', systemRole: 'private_deposits', defaultVatCode: null, closesAtYearEnd: true },
    { code: '0520', name: 'Privé-opnamen', type: 'equity', systemRole: 'private_withdrawals', defaultVatCode: null, closesAtYearEnd: true },
    { code: '0530', name: 'Privé: inkomstenbelasting en Zvw', type: 'equity', systemRole: null, defaultVatCode: null, closesAtYearEnd: true },
  ],
  // B32: every equity account except Eigen vermogen is private, also one the owner made.
  ownEquityClosesAtYearEnd: true,
  privateBooking: { deposits: 'private_deposits', withdrawals: 'private_withdrawals' },
  xafEquity: {
    rgs: [
      ['BEivKapOnd', '0500'],
      ['BEivKapPrsOps', '0510'],
      ['BEivKapProOvp', '0520'],
      ['BEivKapProPri', '0530'],
      ['BEivKapPro', '0520'],
      ['BEiv', '0500'],
    ],
    names: [[/resultaat (openstaande|vorige|voorgaande) boekja/i, '0500']],
  },
  words: {
    buyer: 'een Nederlandse eenmanszaak',
    private: 'Privé',
    privateInline: 'privé',
    privatePaid: 'Privé betaald',
    privatePayment: 'Privébetaling',
    privateRuleHint: 'Een privéregel boekt op de privérekeningen; laat rekening en btw-code leeg.',
    equity: 'Eigen vermogen',
    equityInline: 'eigen vermogen',
    closingExplanation: 'Het resultaat en de privérekeningen worden naar eigen vermogen geboekt',
    closingLine: 'Resultaat en privé naar eigen vermogen',
    mcp: {
      privateBooking: 'Privé-opname (betaling) of privéstorting (ontvangst).',
      privatePayment: 'Legt vast dat een geboekt inkoopstuk met privégeld is betaald: het openstaande bedrag gaat van crediteuren naar privéstortingen.',
      equityAccounts: 'Eigen vermogen en privérekeningen, credit positief.',
    },
  },
};

const PROFILES: Record<LegalForm, LegalFormProfile> = { sole_proprietorship: SOLE_PROPRIETORSHIP };

/** The profile of an administration that did not choose a legal form (yet), and of everything from before the choice existed. */
export const DEFAULT_LEGAL_FORM: LegalForm = 'sole_proprietorship';

export function legalFormProfile(legalForm: LegalForm): LegalFormProfile {
  return PROFILES[legalForm];
}

const byCode = (a: LedgerAccountDef, b: LedgerAccountDef) => (a.code < b.code ? -1 : 1);

/** The whole standard chart of a legal form, by code. */
export function chartOf(profile: LegalFormProfile): readonly LedgerAccountDef[] {
  return [...SHARED_CHART, ...profile.equityAccounts].sort(byCode);
}

/** Whether a new account without a system role goes to 0 when a year is closed. */
export function closesAtYearEnd(profile: LegalFormProfile, type: AccountType): boolean {
  if (type === 'equity') return profile.ownEquityClosesAtYearEnd;
  return type === 'revenue' || type === 'expense';
}

/**
 * The codes that the equity accounts of the profile have in this chart, by their standard code. Often the same;
 * not when the user had an account with that code before the legal form was chosen (B108).
 */
export function equityCodes(profile: LegalFormProfile, chart: readonly { code: string; name: string; type: string; systemRole: string | null }[]): Map<string, string> {
  const equity = chart.filter((a) => a.type === 'equity');
  const out = new Map<string, string>();
  for (const def of profile.equityAccounts) {
    const found = def.systemRole ? equity.find((a) => a.systemRole === def.systemRole) : (equity.find((a) => a.name === def.name) ?? equity.find((a) => a.code === def.code));
    if (found) out.set(def.code, found.code);
  }
  return out;
}

// ===== The equity part, added when the legal form is chosen =====

export interface ExistingAccount {
  id: string;
  code: string;
  type: string;
  systemRole: string | null;
  closesAtYearEnd: boolean;
}

const matches = (a: ExistingAccount, def: LedgerAccountDef) =>
  a.code === def.code && a.type === def.type && a.systemRole === def.systemRole && a.closesAtYearEnd === def.closesAtYearEnd;

/** The code itself, or the next free one when the user made an account with that code. */
function freeCode(code: string, taken: ReadonlySet<string>): string {
  for (let n = Number(code); n < 10_000; n++) {
    const c = String(n).padStart(code.length, '0');
    if (!taken.has(c)) return c;
  }
  throw new Error(`No free account code from ${code}`);
}

/**
 * What changes in the chart when the owner chooses a legal form: `add` is what it still misses, `archive` the
 * equity accounts of the profile the administration had until then, that this legal form does not know. Accounts
 * the user made stay as they are. With bookings nothing changes: the accounts were complete before the first
 * one (B107), the legal form can no longer change, and an account the owner deleted stays away.
 */
export function planEquityAccounts(input: {
  chosen: LegalFormProfile;
  previous: LegalFormProfile;
  existing: readonly ExistingAccount[];
  booked: boolean;
}): { add: LedgerAccountDef[]; archive: ExistingAccount[] } {
  const { chosen, previous, existing, booked } = input;
  if (booked) return { add: [], archive: [] };
  const wanted = (a: ExistingAccount) => chosen.equityAccounts.some((def) => matches(a, def));
  const archive = existing.filter((a) => !wanted(a) && previous.equityAccounts.some((def) => matches(a, def)));
  const kept = existing.filter((a) => !archive.includes(a));
  const taken = new Set(existing.map((a) => a.code));
  const add: LedgerAccountDef[] = [];
  for (const def of chosen.equityAccounts) {
    if (kept.some((a) => matches(a, def) || (def.systemRole !== null && a.systemRole === def.systemRole))) continue;
    const code = freeCode(def.code, taken);
    taken.add(code);
    add.push({ ...def, code });
  }
  return { add, archive };
}
