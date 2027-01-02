/** Small CAMT.053 files with invented statements, such as banks give per day. */

export interface CamtTx {
  date: string;
  amountCents: number;
  name?: string;
  iban?: string;
  description?: string;
  /** The booking date as a `DtTm` with this text, instead of `date` as a `Dt`. */
  dateTime?: string;
  /** A batch: the `NtryDtls` blocks of the entry, each with its parts. Without it there is one block with one part. */
  blocks?: readonly (readonly CamtPart[])[];
  /** A reversal (`RvslInd`) of an earlier entry. */
  reversal?: boolean;
  /** Everything after the value date of the entry, as XML. Instead of `blocks`. */
  rest?: string;
  /** The amount as the file gives it, with other decimals. */
  amountText?: string;
}

/** One `TxDtls`. */
export interface CamtPart {
  amountCents?: number;
  name?: string;
  iban?: string;
  description?: string;
}

export interface CamtStatement {
  account: string;
  from: string;
  to?: string;
  openingCents: number;
  txs?: readonly CamtTx[];
  /** `FrToDt` with these texts instead of whole days, or null to leave it out. */
  period?: { from: string; to: string } | null;
  /** The opening balance as the file gives it: the closing balance of a day before (`PRCD`), or `OPBD` with another date. */
  opening?: { code: 'OPBD' | 'PRCD'; date: string };
  /** What is between the balances and the entries, as XML: more balances and the summary. */
  summary?: string;
}

const euro = (cents: number) => `${Math.trunc(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
const sign = (cents: number) => (cents < 0 ? 'DBIT' : 'CRDT');
export const balance = (code: string, cents: number, date: string) =>
  `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${euro(cents)}</Amt><CdtDbtInd>${sign(cents)}</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`;

export const closingCents = (s: CamtStatement) => (s.txs ?? []).reduce((a, t) => a + t.amountCents, s.openingCents);

function statement(s: CamtStatement, index: number): string {
  const to = s.to ?? s.from;
  const entries = (s.txs ?? []).map((t) => {
    const party = t.amountCents > 0 ? 'Dbtr' : 'Cdtr';
    const part = (p: CamtPart) => {
      const related = `<RltdPties><${party}><Nm>${p.name ?? 'Tegenpartij'}</Nm></${party}>${p.iban ? `<${party}Acct><Id><IBAN>${p.iban}</IBAN></Id></${party}Acct>` : ''}</RltdPties>`;
      const amount = p.amountCents === undefined ? '' : `<AmtDtls><TxAmt><Amt Ccy="EUR">${euro(p.amountCents)}</Amt></TxAmt></AmtDtls>`;
      return `<TxDtls>${amount}${related}<RmtInf><Ustrd>${p.description ?? 'Betaling'}</Ustrd></RmtInf></TxDtls>`;
    };
    const details = t.rest ?? (t.blocks ?? [[{ name: t.name, iban: t.iban, description: t.description }]]).map((b) => `<NtryDtls>${b.map(part).join('')}</NtryDtls>`).join('');
    const booked = t.dateTime ? `<DtTm>${t.dateTime}</DtTm>` : `<Dt>${t.date}</Dt>`;
    return `<Ntry><Amt Ccy="EUR">${t.amountText ?? euro(t.amountCents)}</Amt><CdtDbtInd>${sign(t.amountCents)}</CdtDbtInd>${t.reversal ? '<RvslInd>true</RvslInd>' : ''}<Sts>BOOK</Sts><BookgDt>${booked}</BookgDt><ValDt><Dt>${t.date}</Dt></ValDt>${details}</Ntry>`;
  });
  const range = s.period === undefined ? { from: `${s.from}T00:00:00`, to: `${to}T23:59:59` } : s.period;
  const period = range ? `<FrToDt><FrDtTm>${range.from}</FrDtTm><ToDtTm>${range.to}</ToDtTm></FrToDt>` : '';
  const opening = s.opening ?? { code: 'OPBD', date: s.from };
  return (
    `<Stmt><Id>S${index}</Id><CreDtTm>${to}T23:00:00</CreDtTm>${period}` +
    `<Acct><Id><IBAN>${s.account}</IBAN></Id><Ccy>EUR</Ccy></Acct>${balance(opening.code, s.openingCents, opening.date)}${balance('CLBD', closingCents(s), to)}${s.summary ?? ''}${entries.join('')}</Stmt>`
  );
}

export function camtXml(statements: readonly CamtStatement[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>M1</MsgId><CreDtTm>2026-12-01T00:00:00</CreDtTm></GrpHdr>${statements.map(statement).join('')}</BkToCstmrStmt></Document>`;
}

export const camtBytes = (...statements: CamtStatement[]) => new TextEncoder().encode(camtXml(statements));

/** One file per day with one transaction each, as in the zip of some banks. */
export function dailyFiles(account: string, openingCents: number, days: readonly CamtTx[]): { name: string; data: Uint8Array }[] {
  let opening = openingCents;
  return days.map((t) => {
    const s = { account, from: t.date, openingCents: opening, txs: [t] };
    opening = closingCents(s);
    return { name: `CAMT053_${account}_${t.date}.xml`, data: camtBytes(s) };
  });
}
