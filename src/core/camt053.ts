import {
  BankFileError,
  type ParsedStatement,
  type ParsedTransaction,
  assertBankDate,
  bankAmountToCents,
  cleanText,
  counterIban,
  normalizeIban,
} from './bank-statement';
import { type Cents } from './money';
import { addDays } from './sales-invoice';
import { XmlError, type XmlElement, child, children, parseXml, textAt } from './xml';

/**
 * CAMT.053 (Bank to Customer Statement), versions 001.02 up to 001.13, as ING exports it
 * (PLAN.md 2). Read by local element names, so namespace prefixes do not matter.
 *
 * Rules: only EUR; only booked entries (status BOOK) become transactions; when the file states the
 * number and sum of its entries (TxsSummry) they must match, otherwise the file is broken. Several
 * statements of the same account, oldest or newest first, are merged when each one's opening balance
 * is the previous closing balance. Whether opening plus transactions equals closing is a warning, not an error
 * (see statementWarnings), so a file with a missing entry can still be inspected.
 */

const CAMT053_NS = /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.\d\d$/;

/** An amount or a sum. Banks write more than two decimals in both; those must be zeros (Rabobank: up to 5 and 17). */
const centsOf = (text: string, label: string): Cents => bankAmountToCents(text.trim().replace(/(\.\d\d)0+$/, '$1'), '.', label);

function amountOf(el: XmlElement | undefined, label: string): Cents {
  if (!el) throw new BankFileError(`Ontbrekend ${label}.`);
  const ccy = el.attributes.Ccy;
  if (ccy && ccy !== 'EUR') throw new BankFileError(`Alleen rekeningen in EUR worden ondersteund (gevonden: ${ccy}).`);
  // CAMT amounts are unsigned; the direction is in CdtDbtInd.
  if (el.text.trim().startsWith('-')) throw new BankFileError(`Ongeldig ${label}: een negatief bedrag hoort niet in CAMT.053.`);
  return centsOf(el.text, label);
}

function signed(amount: Cents, indicator: string | null, label: string): Cents {
  if (indicator === 'CRDT') return amount;
  if (indicator === 'DBIT') return amount === 0 ? 0 : -amount;
  throw new BankFileError(`Ongeldige credit/debet-aanduiding bij ${label}.`);
}

/**
 * The day of a date with a time: the day as the bank writes it, also with a zone (B278). The balances and the period of a
 * statement are in the days of the bank, and a transaction that was read before keeps its date when it is read again.
 */
const dayOf = (dateTime: string, label: string): string => assertBankDate(dateTime.slice(0, 10), label);

/** A date element: <Dt>yyyy-mm-dd</Dt> or <DtTm>yyyy-mm-ddThh:mm:ss</DtTm>. */
function dateOf(el: XmlElement | undefined, label: string): string | null {
  if (!el) return null;
  const dateTime = textAt(el, 'DtTm');
  const date = textAt(el, 'Dt');
  return date === null && dateTime !== null ? dayOf(dateTime, label) : assertBankDate(date, label);
}

function statusOf(entry: XmlElement): string | null {
  // 001.02: <Sts>BOOK</Sts>; 001.08+: <Sts><Cd>BOOK</Cd></Sts>.
  return textAt(entry, 'Sts', 'Cd') ?? textAt(entry, 'Sts');
}

/** Party name: <Nm> directly (001.02) or under <Pty> (001.08+). */
function partyName(party: XmlElement | undefined): string | null {
  return cleanText(textAt(party, 'Nm') ?? textAt(party, 'Pty', 'Nm'));
}

function accountIban(acct: XmlElement | undefined): string | null {
  return normalizeIban(textAt(acct, 'Id', 'IBAN'));
}

/** The number of an account that is not given as an IBAN, as of a savings account. */
function otherAccount(acct: XmlElement | undefined): string | null {
  const id = accountIban(acct) ? null : normalizeIban(textAt(acct, 'Id', 'Othr', 'Id'));
  return id === 'NOTPROVIDED' ? null : id;
}

/**
 * The account of a counterparty to show. Another number that looks like an IBAN is left out: an IBAN is part of the key
 * that recognises a transaction (`dedupeKeyMaterial`), and one that was read before has none there.
 */
function counterAccount(acct: XmlElement | undefined): string | null {
  const other = otherAccount(acct);
  return accountIban(acct) ?? (counterIban(other) === '' ? other : null);
}

/**
 * The identifier of the creditor of a direct debit: the SEPA one, or that of an organisation that does not say what it is.
 * An id with another scheme, as a customer number, is not it.
 */
function creditorIdOf(details: XmlElement | undefined): string | null {
  const parties = child(details, 'RltdPties');
  const idOf = (party: XmlElement | undefined, kind: 'OrgId' | 'PrvtId', schemes: readonly (string | null)[]) => {
    const of = child(party, 'Id', kind) ?? child(party, 'Pty', 'Id', kind);
    return textAt(children(of, 'Othr').find((id) => schemes.includes(textAt(id, 'SchmeNm', 'Prtry') ?? textAt(id, 'SchmeNm', 'Cd'))), 'Id');
  };
  // A private id can also be the number of a person: only one that says it is this identifier.
  const sepaId = (party: XmlElement | undefined) => idOf(party, 'PrvtId', ['SEPA']);
  const creditor = child(parties, 'Cdtr');
  // Rabobank gives it as a party of its own.
  const own = children(parties, 'Prtry').find((p) => textAt(p, 'Tp') === 'CreditorSchemeIdentification');
  return idOf(creditor, 'OrgId', ['SEPA', null]) ?? sepaId(creditor) ?? sepaId(own);
}

/** Unstructured remittance lines; a line of the maximum length (140) was cut and continues without a space. */
function remittance(details: readonly XmlElement[]): string | null {
  const parts: string[] = [];
  for (const d of details) {
    let text = '';
    for (const u of children(child(d, 'RmtInf'), 'Ustrd')) {
      const line = u.text;
      text += text === '' || text.length % 140 === 0 ? line : ` ${line}`;
    }
    if (cleanText(text)) parts.push(text);
  }
  return cleanText(parts.join('; '));
}

function balances(stmt: XmlElement) {
  const byType = new Map<string, Cents>();
  const dates = new Map<string, string | null>();
  for (const bal of children(stmt, 'Bal')) {
    const type = textAt(bal, 'Tp', 'CdOrPrtry', 'Cd') ?? textAt(bal, 'Tp', 'CdOrPrtry', 'Prtry');
    if (!type || byType.has(type)) continue;
    byType.set(type, signed(amountOf(child(bal, 'Amt'), 'saldo'), textAt(bal, 'CdtDbtInd'), 'saldo'));
    dates.set(type, dateOf(child(bal, 'Dt'), 'saldodatum'));
  }
  const openingType = byType.has('OPBD') ? 'OPBD' : byType.has('PRCD') ? 'PRCD' : null;
  if (!openingType) throw new BankFileError('Het beginsaldo (OPBD) ontbreekt.');
  if (!byType.has('CLBD')) throw new BankFileError('Het eindsaldo (CLBD) ontbreekt.');
  return {
    opening: byType.get(openingType)!,
    // PRCD is the closing balance of the previous day: the period starts the day after.
    openingDate: openingType === 'OPBD' ? (dates.get('OPBD') ?? null) : null,
    previousDate: openingType === 'PRCD' ? (dates.get('PRCD') ?? null) : null,
    closing: byType.get('CLBD')!,
    closingDate: dates.get('CLBD') ?? null,
  };
}

function checkSummary(stmt: XmlElement, entries: readonly XmlElement[], amounts: readonly Cents[]) {
  const summary = child(stmt, 'TxsSummry', 'TtlNtries');
  if (!summary) return;
  const count = textAt(summary, 'NbOfNtries');
  if (count !== null && Number(count) !== entries.length) {
    throw new BankFileError(`Het aantal boekingen (${entries.length}) klopt niet met de kop van het bestand (${count}). Het bestand is onvolledig of beschadigd.`);
  }
  const total = textAt(summary, 'Sum');
  if (total !== null) {
    const abs = amounts.reduce((a, v) => a + BigInt(Math.abs(v)), 0n);
    if (BigInt(centsOf(total, 'totaal')) !== abs) {
      throw new BankFileError('De som van de boekingen klopt niet met de kop van het bestand. Het bestand is onvolledig of beschadigd.');
    }
  }
  if (!netTotalFits(summary, amounts.reduce((a, v) => a + BigInt(v), 0n))) {
    throw new BankFileError('Het netto totaal van de boekingen klopt niet met de kop van het bestand.');
  }
}

/**
 * Whether the net total of a summary fits the sum of the entries. 001.02 has the amount and its direction straight under
 * TtlNtries; later versions have them in TtlNetNtry. The size must be the same. The direction must fit when the amount has
 * no minus sign: a bank that writes one gives the direction twice. Straight under TtlNtries the direction is a field of
 * its own and can be missing. What is not there or is no number says nothing.
 */
function netTotalFits(summary: XmlElement, net: bigint): boolean {
  const nested = child(summary, 'TtlNetNtry');
  const text = (nested ? textAt(nested, 'Amt') : textAt(summary, 'TtlNetNtryAmt'))?.trim() ?? '';
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text)) return true;
  let size: bigint;
  try {
    size = BigInt(centsOf(text.replace(/^[+-]/, ''), 'nettototaal'));
  } catch (e) {
    if (e instanceof BankFileError) return false;
    throw e;
  }
  if (size !== (net < 0n ? -net : net)) return false;
  if (text.startsWith('-')) return true;
  const direction = textAt(nested ?? summary, 'CdtDbtInd');
  if (direction === null) return nested === undefined;
  return (direction === 'CRDT' && net >= 0n) || (direction === 'DBIT' && net <= 0n);
}

function transactionOf(entry: XmlElement, amount: Cents, ownIban: string): ParsedTransaction {
  const bookingDate = dateOf(child(entry, 'BookgDt'), 'boekdatum');
  if (!bookingDate) throw new BankFileError('Een boeking zonder boekdatum.');
  const valueDate = dateOf(child(entry, 'ValDt'), 'valutadatum') ?? bookingDate;
  const details = children(entry, 'NtryDtls').flatMap((block) => children(block, 'TxDtls'));
  const first = details[0];
  // The counterparty is the debtor of a receipt and the creditor of a payment. When that side is our own
  // account or has no account while the other side has one (a returned direct debit), the other side is.
  const sideOf = (d: XmlElement | undefined, debtor: boolean) => ({
    party: child(child(d, 'RltdPties'), debtor ? 'Dbtr' : 'Cdtr'),
    acct: child(child(d, 'RltdPties'), debtor ? 'DbtrAcct' : 'CdtrAcct'),
  });
  const sideFor = (d: XmlElement | undefined) => {
    const expected = sideOf(d, amount > 0);
    const other = sideOf(d, amount <= 0);
    const ibanOf = (x: ReturnType<typeof sideOf>) => accountIban(x.acct);
    const own = ibanOf(expected) === ownIban;
    const missing = !ibanOf(expected) && !partyName(expected.party);
    if ((own || missing) && (ibanOf(other) || partyName(other.party)) && ibanOf(other) !== ownIban) return other;
    return expected;
  };
  const party = (d: XmlElement | undefined) => sideFor(d).party;
  const acct = (d: XmlElement | undefined) => sideFor(d).acct;
  // A batch (several TxDtls) only keeps a counterparty when all details share the same account.
  const accounts = new Set(details.map((d) => counterAccount(acct(d))));
  const single = details.length <= 1 || accounts.size === 1;
  const refs = child(first, 'Refs');
  const e2e = single ? cleanText(textAt(refs, 'EndToEndId')) : null;
  const domain = child(entry, 'BkTxCd', 'Domn');
  const family = child(domain, 'Fmly');
  const transactionCode = domain
    ? [textAt(domain, 'Cd'), textAt(family, 'Cd'), textAt(family, 'SubFmlyCd')].filter(Boolean).join('/')
    : textAt(entry, 'BkTxCd', 'Prtry', 'Cd');
  const description = remittance(details) ?? cleanText(details.map((d) => textAt(d, 'AddtlTxInf') ?? '').join(' ')) ?? cleanText(textAt(entry, 'AddtlNtryInf'));
  const raw: Record<string, string> = {};
  const put = (k: string, v: string | null | undefined) => {
    if (v) raw[k] = v;
  };
  put('ntryRef', textAt(entry, 'NtryRef'));
  put('acctSvcrRef', textAt(entry, 'AcctSvcrRef'));
  put('proprietaryCode', textAt(entry, 'BkTxCd', 'Prtry', 'Cd'));
  put('additionalInfo', textAt(first, 'AddtlTxInf') ?? textAt(entry, 'AddtlNtryInf'));
  put('transactionDateTime', textAt(first, 'RltdDts', 'TxDtTm'));
  if (single) put('counterAccount', otherAccount(acct(first)));
  // Of the party that collected a direct debit, so only when money went out.
  if (amount < 0) put('creditorId', creditorIdOf(first));
  // A batch of which the bank gives the total only.
  const batch = children(entry, 'NtryDtls').map((block) => child(block, 'Btch')).find((b) => b !== undefined);
  put('batchReference', textAt(batch, 'PmtInfId') ?? textAt(batch, 'MsgId'));
  put('batchCount', textAt(batch, 'NbOfTxs'));
  if (details.length > 1) raw.details = String(details.length);
  return {
    bookingDate,
    valueDate,
    amountCents: amount,
    counterpartyName: single ? partyName(party(first)) : null,
    counterpartyIban: single ? counterAccount(acct(first)) : null,
    description,
    paymentReference: single ? cleanText(textAt(first, 'RmtInf', 'Strd', 'CdtrRefInf', 'Ref')) : null,
    endToEndId: e2e === 'NOTPROVIDED' ? null : e2e,
    mandateId: single ? cleanText(textAt(refs, 'MndtId')) : null,
    bankReference: cleanText(textAt(entry, 'AcctSvcrRef') ?? textAt(entry, 'NtryRef') ?? textAt(refs, 'AcctSvcrRef')),
    transactionCode: transactionCode || null,
    balanceAfterCents: null,
    raw,
  };
}

/** The first day of a statement that has only balances: the day after PRCD, at most the day of CLBD (B278). */
function quietSince({ previousDate, closingDate }: ReturnType<typeof balances>): string | null {
  const next = previousDate && addDays(previousDate, 1);
  return next && closingDate && next > closingDate ? closingDate : next;
}

function parseStatement(stmt: XmlElement): ParsedStatement {
  const acct = child(stmt, 'Acct');
  const iban = accountIban(acct);
  if (!iban) throw new BankFileError('Het IBAN van de rekening ontbreekt.');
  const ccy = textAt(acct, 'Ccy');
  if (ccy && ccy !== 'EUR') throw new BankFileError(`Alleen rekeningen in EUR worden ondersteund (gevonden: ${ccy}).`);
  const bal = balances(stmt);
  const entries = children(stmt, 'Ntry');
  const amounts = entries.map((e) => signed(amountOf(child(e, 'Amt'), 'bedrag'), textAt(e, 'CdtDbtInd'), 'een boeking'));
  checkSummary(stmt, entries, amounts);
  const transactions = entries.flatMap((e, i) => (statusOf(e) === 'BOOK' ? [transactionOf(e, amounts[i]!, iban)] : []));
  transactions.sort((a, b) => (a.bookingDate < b.bookingDate ? -1 : a.bookingDate > b.bookingDate ? 1 : 0));
  const range = child(stmt, 'FrToDt');
  const [fromTime, toTime] = [textAt(range, 'FrDtTm'), textAt(range, 'ToDtTm')];
  const [fromLabel, toLabel] = ['begindatum van het afschrift', 'einddatum van het afschrift'];
  const from = (fromTime === null ? null : dayOf(fromTime, fromLabel)) ?? bal.openingDate ?? transactions[0]?.bookingDate ?? quietSince(bal);
  const to = (toTime === null ? null : dayOf(toTime, toLabel)) ?? bal.closingDate ?? transactions.at(-1)?.bookingDate ?? from;
  const periodStart = assertBankDate(from, fromLabel);
  const periodEnd = assertBankDate(to, toLabel);
  if (periodEnd < periodStart) throw new BankFileError('De einddatum van het afschrift ligt voor de begindatum.');
  return { format: 'camt053', accountIban: iban, currency: 'EUR', periodStart, periodEnd, openingBalanceCents: bal.opening, closingBalanceCents: bal.closing, transactions };
}

/** Every statement of a file, as it is in there: possibly of several accounts, or several of one account. */
export function camt053Statements(text: string): ParsedStatement[] {
  let root: XmlElement;
  try {
    root = parseXml(text);
  } catch (e) {
    if (e instanceof XmlError) throw new BankFileError(`Geen geldig XML-bestand: ${e.message}`);
    throw e;
  }
  const ns = root.attributes.xmlns ?? Object.entries(root.attributes).find(([k]) => k !== 'schemaLocation' && /camt\.053/.test(root.attributes[k] ?? ''))?.[1];
  const body = child(root, 'BkToCstmrStmt');
  if (root.name !== 'Document' || !body || (ns !== undefined && !CAMT053_NS.test(ns))) {
    throw new BankFileError('Dit is geen CAMT.053-afschrift (Bank to Customer Statement).');
  }
  const statements = children(body, 'Stmt').map(parseStatement);
  if (statements.length === 0) throw new BankFileError('Het bestand bevat geen afschrift.');
  return statements;
}

/**
 * Makes one statement of several of the same account, in any order. The same statement twice counts once: a file
 * that was downloaded twice. Each opening balance must be the closing balance before it, or a statement is missing.
 */
export function joinStatements(all: readonly ParsedStatement[]): ParsedStatement {
  const statements = all.length === 1 ? all : [...new Map(all.map((s) => [JSON.stringify(s), s])).values()];
  if (statements.length === 1) return statements[0]!;
  // Reversed first when the newest is on top, so statements of the same day also end up oldest first.
  const ordered = statements[0]!.periodStart > statements.at(-1)!.periodStart ? [...statements].reverse() : [...statements];
  ordered.sort((a, b) => (a.periodStart < b.periodStart ? -1 : a.periodStart > b.periodStart ? 1 : 0));
  orderWithinDays(ordered);
  for (let i = 1; i < ordered.length; i++) {
    const s = ordered[i]!;
    if (s.openingBalanceCents !== ordered[i - 1]!.closingBalanceCents) {
      const nl = `${s.periodStart.slice(8, 10)}-${s.periodStart.slice(5, 7)}-${s.periodStart.slice(0, 4)}`;
      throw new BankFileError(`Rekening ${s.accountIban}: het afschrift van ${nl} sluit niet aan op het vorige afschrift in het bestand.`);
    }
  }
  return {
    ...ordered[0]!,
    periodEnd: ordered.reduce((d, s) => (s.periodEnd > d ? s.periodEnd : d), ordered[0]!.periodEnd),
    closingBalanceCents: ordered.at(-1)!.closingBalanceCents,
    transactions: ordered.flatMap((s) => s.transactions),
  };
}

/** Files of the same day come in any order: puts them in the order in which their balances connect, when there is one. */
function orderWithinDays(ordered: ParsedStatement[]): void {
  for (let from = 0; from < ordered.length; ) {
    let to = from + 1;
    while (to < ordered.length && ordered[to]!.periodStart === ordered[from]!.periodStart) to++;
    if (to - from > 1) {
      const day = ordered.slice(from, to);
      const chain = chainOf(day, from > 0 ? ordered[from - 1]!.closingBalanceCents : undefined);
      if (chain) ordered.splice(from, day.length, ...chain);
    }
    from = to;
  }
}

/**
 * The statements of one day as a chain of balances, or null when there is none. Every statement leads from one balance
 * to another and is used once, so this is an Eulerian path (Hierholzer): a balance may come back during the day.
 */
function chainOf(day: readonly ParsedStatement[], before: number | null | undefined): ParsedStatement[] | null {
  const connects = (list: readonly ParsedStatement[]) => list.every((s, i) => (i === 0 ? before === undefined || s.openingBalanceCents === before : s.openingBalanceCents === list[i - 1]!.closingBalanceCents));
  if (connects(day)) return [...day];
  const leaving = new Map<number | null, ParsedStatement[]>();
  const surplus = new Map<number | null, number>();
  for (const s of day) {
    const list = leaving.get(s.openingBalanceCents);
    if (list) list.push(s);
    else leaving.set(s.openingBalanceCents, [s]);
    surplus.set(s.openingBalanceCents, (surplus.get(s.openingBalanceCents) ?? 0) + 1);
    surplus.set(s.closingBalanceCents, (surplus.get(s.closingBalanceCents) ?? 0) - 1);
  }
  // Without a balance before the day it starts at the balance that more statements leave than reach.
  const start = before !== undefined ? before : (day.find((s) => surplus.get(s.openingBalanceCents)! > 0) ?? day[0]!).openingBalanceCents;
  const stack: { balance: number | null; by: ParsedStatement | null }[] = [{ balance: start, by: null }];
  const chain: ParsedStatement[] = [];
  while (stack.length > 0) {
    const next = leaving.get(stack.at(-1)!.balance)?.pop();
    if (next) stack.push({ balance: next.closingBalanceCents, by: next });
    else {
      const { by } = stack.pop()!;
      if (by) chain.push(by);
    }
  }
  chain.reverse();
  return chain.length === day.length && connects(chain) ? chain : null;
}

export function parseCamt053(text: string): ParsedStatement {
  const statements = camt053Statements(text);
  if (statements.some((s) => s.accountIban !== statements[0]!.accountIban)) throw new BankFileError('Het bestand bevat afschriften van meer dan één rekening. Importeer per rekening.');
  return joinStatements(statements);
}
