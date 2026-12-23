import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Inventor, inventDates, inventInt } from './invent';

/**
 * Makes the anonymised bank test files in tests/fixtures/bank from the real exports in fixtures/
 * (PLAN.md fase 5). Names, IBANs, references, mandates, descriptions, dates, amounts and balances are
 * all replaced by invented values (B69); only the structure and the bank codes stay. The same
 * transaction gets the same invented values in both files, so cross-format deduplication can be tested.
 *
 * Next to each file it writes the expected parse outcome (`*.verwacht.json`). That outcome is built
 * here from the invented model, with its own simple extraction, never with the parsers in src/core.
 *
 * Usage: pnpm anonymize:fixtures   (reads fixtures/ing-camt053.xml and fixtures/ing.csv)
 * Prints counts only, never values from fixtures/ (CLAUDE.md).
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC_CAMT = path.join(ROOT, 'fixtures/ing-camt053.xml');
const SRC_CSV = path.join(ROOT, 'fixtures/ing.csv');
const OUT = path.join(ROOT, 'tests/fixtures/bank');

// ===== Small helpers (no floats: amounts are handled as text) =====

function cents(text: string): number {
  const m = /^(-?)(\d+)(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (!m) throw new Error('unexpected amount format');
  const v = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] ? -v : v;
}

const pad = (n: number, w: number) => String(n).padStart(w, '0');

/** A valid Dutch IBAN (mod-97 check digits) for bank code `bank` and account number `n`. */
function makeIban(bank: string, n: number): string {
  const bban = `${bank}${pad(n, 10)}`;
  const numeric = `${bban}NL00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  const check = 98n - (BigInt(numeric) % 97n);
  return `NL${pad(Number(check), 2)}${bban}`;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unesc(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function tagText(block: string, tag: string): string | null {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(block);
  return m ? unesc(m[1]!) : null;
}

/** dd/mm/yyyy or dd-mm-yyyy from an ISO date. */
const dmy = (iso: string, sep: string) => iso.split('-').reverse().join(sep);

// ===== Read the originals =====

interface CamtEntry {
  block: string;
  bookingDate: string;
  amountCents: number;
  counterIban: string | null;
  counterName: string | null;
  family: string;
  hasUstrd: boolean;
  hasStrd: boolean;
  hasAddtl: boolean;
  hasE2e: boolean;
  hasMandate: boolean;
  hasCreditorId: boolean;
}

function readCamt(xml: string) {
  const blocks = xml.match(/<Ntry>[\s\S]*?<\/Ntry>/g) ?? [];
  const entries: CamtEntry[] = blocks.map((block) => {
    const credit = tagText(block, 'CdtDbtInd') === 'CRDT';
    const amount = cents(tagText(block, 'Amt') ?? '');
    const party = credit ? /<Dbtr>([\s\S]*?)<\/Dbtr>/.exec(block) : /<Cdtr>([\s\S]*?)<\/Cdtr>/.exec(block);
    const acct = credit ? /<DbtrAcct>([\s\S]*?)<\/DbtrAcct>/.exec(block) : /<CdtrAcct>([\s\S]*?)<\/CdtrAcct>/.exec(block);
    return {
      block,
      bookingDate: tagText(/<BookgDt>[\s\S]*?<\/BookgDt>/.exec(block)![0], 'Dt')!,
      amountCents: credit ? amount : -amount,
      counterIban: acct ? tagText(acct[1]!, 'IBAN') : null,
      counterName: party ? tagText(party[1]!, 'Nm') : null,
      family: tagText(/<Fmly>[\s\S]*?<\/Fmly>/.exec(block)![0], 'Cd')!,
      hasUstrd: block.includes('<Ustrd>'),
      hasStrd: block.includes('<Strd>'),
      hasAddtl: block.includes('<AddtlTxInf>'),
      hasE2e: block.includes('<EndToEndId>'),
      hasMandate: block.includes('<MndtId>'),
      hasCreditorId: /<Cdtr><Nm>[^<]*<\/Nm><Id>/.test(block),
    };
  });
  return { head: xml.slice(0, xml.indexOf('<Ntry>')), tail: xml.slice(xml.lastIndexOf('</Ntry>') + '</Ntry>'.length), entries };
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ';') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

interface CsvRow {
  date: string;
  name: string;
  account: string;
  counterparty: string;
  code: string;
  dc: string;
  amount: string;
  type: string;
  notes: string;
  balance: string;
  tag: string;
  bookingDate: string;
  amountCents: number;
}

function readCsv(text: string) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = lines[0]!;
  const rows: CsvRow[] = lines.slice(1).map((l) => {
    const [date, name, account, counterparty, code, dc, amount, type, notes, balance, tag] = parseCsvLine(l);
    if (tag === undefined) throw new Error('unexpected CSV row');
    const signed = (dc === 'Debit' ? -1 : 1) * cents(amount!);
    return { date: date!, name: name!, account: account!, counterparty: counterparty!, code: code!, dc: dc!, amount: amount!, type: type!, notes: notes!, balance: balance!, tag, bookingDate: `${date!.slice(0, 4)}-${date!.slice(4, 6)}-${date!.slice(6, 8)}`, amountCents: signed };
  });
  return { header, rows };
}

// ===== Pair the two files on (date, signed amount, counter IBAN, sequence) =====

const keyOf = (date: string, amount: number, iban: string | null) => `${date}|${amount}|${iban ?? ''}`;

function withSeq<T>(items: T[], key: (t: T) => string): { item: T; key: string }[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const k = key(item);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return { item, key: `${k}#${n}` };
  });
}

// ===== Invented values =====

/** Lowest and highest invented amount (cents) per ING transaction code. */
const RANGES: Record<string, [number, number]> = { OV: [40000, 250000], DV: [700, 1900], BA: [250, 6000], IC: [500, 6500], ID: [500, 9000], GT: [500, 12000] };

const toText = (cents: number, separator: string) => `${cents < 0 ? '-' : ''}${Math.trunc(Math.abs(cents) / 100)}${separator}${pad(Math.abs(cents) % 100, 2)}`;

/** The first and last day of the month before `iso`, as in the bank costs: "01-01-2025 / 31-01-2025". */
function previousMonth(iso: string): string {
  const [year, month] = iso.split('-').map(Number) as [number, number];
  const day = (n: number) => new Date(Date.UTC(year, month - 1, n)).toISOString().slice(0, 10);
  return `${dmy(`${day(0).slice(0, 8)}01`, '-')} / ${dmy(day(0), '-')}`;
}

/**
 * Replaces the amounts, dates and balances of both files, in place. A repeated payment to the same
 * counterparty keeps one (invented) amount; the balance runs on from an invented opening balance.
 */
function inventFigures(pairs: { entry: CamtEntry; row: CsvRow }[], csvChrono: CsvRow[]): { openingCents: number; closingCents: number } {
  const inv = new Inventor('bank');
  const dates = inventDates('bank', pairs.map((p) => p.entry.bookingDate));
  for (const { entry, row } of pairs) {
    const cents = Math.sign(entry.amountCents) * inv.amount(`${row.code}|${entry.counterIban ?? row.name}`, String(Math.abs(entry.amountCents)), ...RANGES[row.code]!);
    if (cents === entry.amountCents) throw new Error('an original amount is still there');
    const date = dates.get(entry.bookingDate)!;
    entry.block = entry.block
      .replace(/<Amt Ccy="EUR">[^<]*<\/Amt>/g, `<Amt Ccy="EUR">${toText(Math.abs(cents), '.')}</Amt>`)
      .replace(/<(BookgDt|ValDt)><Dt>[^<]*<\/Dt>/g, `<$1><Dt>${date}</Dt>`)
      .replace(/<TxDtTm>\d{4}-\d\d-\d\d/g, `<TxDtTm>${date}`);
    entry.bookingDate = row.bookingDate = date;
    entry.amountCents = row.amountCents = cents;
    row.date = date.replace(/-/g, '');
    row.amount = toText(Math.abs(cents), ',');
  }
  const openingCents = inventInt('bank|opening balance', 100000, 200000);
  let balance = openingCents;
  for (const row of csvChrono) {
    balance += row.amountCents;
    if (balance <= 0) throw new Error('the invented balance is not positive; choose other ranges');
    row.balance = toText(balance, ',');
  }
  return { openingCents, closingCents: balance };
}

const SUPPLIERS = [
  'Boekhoudpakket Delta B.V.', 'Cloudhost Noord B.V.', 'Domeinwinkel Zuid', 'Ontwikkeltools Oost NV', 'Serverpark West B.V.',
  'Cursusplatform Midden', 'Softwarehuis Kade B.V.', 'Betaaldienst Brug B.V.', 'Webwinkel Polder', 'Telecom Duin B.V.',
  'Hardware Haven B.V.', 'Kantoorartikelen Dijk', 'Abonnementen Akker B.V.', 'Datadienst Molen', 'Licentiebureau Sloot',
];
const CUSTOMERS = ['Klant Alfa B.V.', 'Klant Beta', 'Opdrachtgever Gamma B.V.', 'Eigen privérekening'];
const SHOPS = ['Winkel Noordplein', 'Winkel Stationsstraat', 'Winkel Marktplein', 'Winkel Havenkade', 'Winkel Kerkstraat'];

export interface ExpectedTransaction {
  bookingDate: string;
  valueDate: string;
  amountCents: number;
  counterpartyName: string | null;
  counterpartyIban: string | null;
  description: string | null;
  paymentReference: string | null;
  endToEndId: string | null;
  mandateId: string | null;
  bankReference: string | null;
  transactionCode: string | null;
  balanceAfterCents: number | null;
}

export interface ExpectedStatement {
  format: 'camt053' | 'ing_csv';
  accountIban: string;
  currency: 'EUR';
  periodStart: string;
  periodEnd: string;
  openingBalanceCents: number;
  closingBalanceCents: number;
  transactions: ExpectedTransaction[];
}

function main() {
  const camtXml = readFileSync(SRC_CAMT, 'utf8');
  const csvText = readFileSync(SRC_CSV, 'utf8').replace(/^\uFEFF/, '');
  const camt = readCamt(camtXml);
  const csv = readCsv(csvText);
  if (csv.header !== '"Date";"Name / Description";"Account";"Counterparty";"Code";"Debit/credit";"Amount (EUR)";"Transaction type";"Notifications";"Resulting balance";"Tag"') {
    throw new Error('unexpected CSV header');
  }

  // Chronological order: the CAMT file is oldest first, the CSV newest first.
  const csvChrono = [...csv.rows].reverse();
  const camtKeyed = withSeq(camt.entries, (e) => keyOf(e.bookingDate, e.amountCents, e.counterIban));
  const csvKeyed = withSeq(csvChrono, (r) => keyOf(r.bookingDate, r.amountCents, r.counterparty || null));
  const csvByKey = new Map(csvKeyed.map((x) => [x.key, x.item]));
  if (camtKeyed.length !== csvKeyed.length || camtKeyed.some((x) => !csvByKey.has(x.key))) {
    throw new Error('the CAMT and CSV files do not contain the same transactions');
  }

  const pairs = camtKeyed.map(({ item, key }) => ({ entry: item, row: csvByKey.get(key)! }));
  const figures = inventFigures(pairs, csvChrono);

  const ownIbanOriginal = /<Acct><Id><IBAN>([^<]+)<\/IBAN>/.exec(camt.head)![1]!;
  const ownIban = makeIban('TEST', 1234567);
  if (csv.rows.some((r) => r.account !== ownIbanOriginal)) throw new Error('CSV has more than one account');

  // Counterparties by IBAN, in order of first appearance.
  const counterIndex = new Map<string, number>();
  const counterName = new Map<string, string>();
  let suppliers = 0;
  let customers = 0;
  for (const { item } of camtKeyed) {
    if (!item.counterIban || counterIndex.has(item.counterIban)) continue;
    counterIndex.set(item.counterIban, counterIndex.size + 1);
    counterName.set(item.counterIban, item.amountCents > 0 ? CUSTOMERS[customers++ % CUSTOMERS.length]! : SUPPLIERS[suppliers++ % SUPPLIERS.length]!);
  }
  const fakeIban = (iban: string) => makeIban('XBNK', 1000 + counterIndex.get(iban)!);

  const outCamt: string[] = [];
  const outCsv = new Map<CsvRow, string>();
  const expCamt: ExpectedTransaction[] = [];
  const expCsv: ExpectedTransaction[] = [];
  const replaced = new Set<string>();
  let invoice = 0;
  let shops = 0;

  camtKeyed.forEach(({ item: e, key }, i) => {
    const n = i + 1;
    const row = csvByKey.get(key)!;
    const iban = e.counterIban ? fakeIban(e.counterIban) : null;
    const name = e.counterIban ? counterName.get(e.counterIban)! : null;
    const valueDate = tagText(/<ValDt>[\s\S]*?<\/ValDt>/.exec(e.block)![0], 'Dt')!;
    const ref = `REF${pad(n, 8)}`;
    const mandate = e.counterIban ? `MANDAAT-${pad(counterIndex.get(e.counterIban)!, 3)}` : null;
    const creditorId = e.counterIban ? `NL00ZZZ${pad(counterIndex.get(e.counterIban)!, 12)}` : null;
    const ntryRef = `NTRY${pad(n, 8)}`;
    const svcrRef = `SVCR${pad(n, 8)}`;
    for (const t of [e.counterIban, e.counterName, row.name, row.notes, tagText(e.block, 'Ustrd'), tagText(e.block, 'EndToEndId'), tagText(e.block, 'MndtId'), tagText(e.block, 'NtryRef'), tagText(e.block, 'AcctSvcrRef'), tagText(e.block, 'AddtlTxInf'), tagText(e.block, 'Ref')]) {
      if (t) replaced.add(t);
    }

    // Invented description per transaction type.
    let description: string | null;
    let csvName: string;
    let notes: string;
    const periode = previousMonth(e.bookingDate);
    switch (row.code) {
      case 'IC':
        description = `Incasso termijn ${e.bookingDate.slice(0, 7)} klantnr ${pad(counterIndex.get(e.counterIban!)!, 5)}`;
        csvName = name!;
        notes = `Name: ${name} Description: ${description} IBAN: ${iban} Reference: ${ref} Mandate ID: ${mandate} Creditor ID: ${creditorId} Recurrent SEPA direct debit Value date: ${dmy(valueDate, '/')}`;
        break;
      case 'ID':
        description = `Bestelling ${pad(700000 + n, 7)}`;
        csvName = name!;
        notes = `Name: ${name} Description: ${description} IBAN: ${iban} Reference: ${ref} Value date: ${dmy(valueDate, '/')}`;
        break;
      case 'GT':
        description = `Overboeking ${pad(n, 4)}`;
        csvName = name!;
        notes = `Name: ${name} Description: ${description} IBAN: ${iban} Date/time: ${dmy(e.bookingDate, '/')} 12:00:00 Value date: ${dmy(valueDate, '/')}`;
        break;
      case 'OV':
        invoice += 1;
        description = `Factuur 2025-${pad(invoice, 4)}`;
        csvName = name!;
        notes = `Name: ${name} Description: ${description} IBAN: ${iban} Date/time: ${dmy(e.bookingDate, '/')} 12:00:00 Value date: ${dmy(valueDate, '/')}`;
        break;
      case 'DV':
        description = `Factuurnr. ${pad(1000000000 + n, 10)} Betreft IBAN: ${ownIban} Periode: ${periode}`;
        csvName = 'Kosten zakelijk betalingsverkeer';
        notes = `${description} Value date: ${dmy(valueDate, '/')}`;
        break;
      case 'BA':
        csvName = SHOPS[shops++ % SHOPS.length]!;
        description = `Card sequence no.: 001 ${dmy(e.bookingDate, '/')} 12:00 Transaction: X${pad(n, 5)} Term: T${pad(n, 7)}`;
        notes = `${description} Value date: ${dmy(valueDate, '/')}`;
        break;
      default:
        throw new Error('unexpected transaction code');
    }

    // ----- CAMT entry: replace every free text, keep dates, amounts and codes -----
    let b = e.block;
    const set = (tag: string, value: string | null) => {
      b = b.replace(new RegExp(`<${tag}>[^<]*</${tag}>`, 'g'), value === null ? '' : `<${tag}>${esc(value)}</${tag}>`);
    };
    set('NtryRef', ntryRef);
    set('AcctSvcrRef', svcrRef);
    set('EndToEndId', e.hasE2e ? ref : null);
    set('MndtId', mandate);
    set('Nm', name);
    set('IBAN', iban);
    b = b.replace(/<Othr><Id>[^<]*<\/Id>/g, `<Othr><Id>${creditorId}</Id>`);
    const camtDescription = row.code === 'BA' ? `${csvName} ${dmy(e.bookingDate, '-')} 12:00 Pasnr: 001` : row.code === 'DV' ? `Kosten zakelijk betalingsverkeer ${description}` : description;
    set('Ustrd', e.hasUstrd ? camtDescription : null);
    set('AddtlTxInf', e.hasAddtl ? `Pasbetaling ${pad(n, 4)}` : null);
    const strdRef = e.hasStrd ? pad(5000000000000000 + n, 16) : null;
    set('Ref', strdRef);
    // Exact times and the banks of counterparties say more than needed: a fixed time, an invented BIC.
    b = b.replace(/<TxDtTm>(\d{4}-\d\d-\d\d)T[^<]*<\/TxDtTm>/g, '<TxDtTm>$1T12:00:00</TxDtTm>');
    b = b.replace(/<BIC>[^<]*<\/BIC>/g, '<BIC>XBNKNL2A</BIC>');
    outCamt.push(b);
    const family = /<Domn><Cd>([^<]+)<\/Cd><Fmly><Cd>([^<]+)<\/Cd><SubFmlyCd>([^<]+)<\/SubFmlyCd>/.exec(b);
    expCamt.push({
      bookingDate: e.bookingDate,
      valueDate,
      amountCents: e.amountCents,
      counterpartyName: name,
      counterpartyIban: iban,
      description: e.hasUstrd ? camtDescription : null,
      paymentReference: strdRef,
      endToEndId: e.hasE2e ? ref : null,
      mandateId: mandate && e.hasMandate ? mandate : null,
      bankReference: svcrRef,
      transactionCode: family ? `${family[1]}/${family[2]}/${family[3]}` : null,
      balanceAfterCents: null,
    });

    // ----- CSV row -----
    const fields = [row.date, csvName, ownIban, iban ?? '', row.code, row.dc, row.amount, row.type, notes, row.balance, row.tag];
    outCsv.set(row, fields.map((f) => `"${f.replace(/"/g, '""')}"`).join(';'));
    const reference = /Reference: (\S+)/.exec(notes)?.[1] ?? null;
    expCsv.push({
      bookingDate: e.bookingDate,
      valueDate,
      amountCents: e.amountCents,
      counterpartyName: csvName,
      counterpartyIban: iban,
      description,
      paymentReference: null,
      endToEndId: reference,
      mandateId: row.code === 'IC' ? mandate : null,
      bankReference: null,
      transactionCode: row.code,
      balanceAfterCents: cents(row.balance),
    });
  });

  // ----- Header of the CAMT file -----
  replaced.add(ownIbanOriginal);
  const msgId = tagText(camt.head, 'MsgId')!;
  const stmtId = /<Stmt><Id>([^<]+)<\/Id>/.exec(camt.head)![1]!;
  replaced.add(msgId);
  replaced.add(stmtId);
  const head = camt.head
    .replace(`<MsgId>${msgId}</MsgId>`, '<MsgId>MSG-TEST-0001</MsgId>')
    .replace(`<Stmt><Id>${stmtId}</Id>`, '<Stmt><Id>STMT-TEST-0001</Id>')
    .replace(`<IBAN>${ownIbanOriginal}</IBAN>`, `<IBAN>${ownIban}</IBAN>`)
    .replace(/<CreDtTm>[^<]*<\/CreDtTm>/g, '<CreDtTm>2026-01-01T00:00:00</CreDtTm>')
    .replace(/<BIC>[^<]*<\/BIC>/g, '<BIC>TESTNL2A</BIC>')
    // Balances: PRCD and OPBD are the opening balance, the others the closing balance.
    .replace(/<Bal><Tp><CdOrPrtry><Cd>(\w+)<\/Cd><\/CdOrPrtry><\/Tp><Amt Ccy="EUR">[^<]*<\/Amt><CdtDbtInd>\w+</g, (_m, type: string) => {
      const cents = type === 'PRCD' || type === 'OPBD' ? figures.openingCents : figures.closingCents;
      return `<Bal><Tp><CdOrPrtry><Cd>${type}</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${toText(cents, '.')}</Amt><CdtDbtInd>CRDT<`;
    })
    .replace(/<(TtlNtries|TtlCdtNtries|TtlDbtNtries)>(<NbOfNtries>\d+<\/NbOfNtries>)<Sum>[^<]*</g, (_m, name: string, count: string) => {
      const own = pairs.map((p) => p.entry.amountCents).filter((c) => name === 'TtlNtries' || c > 0 === (name === 'TtlCdtNtries'));
      return `<${name}>${count}<Sum>${toText(own.reduce((a, c) => a + Math.abs(c), 0), '.')}<`;
    });
  const xmlOut = head + outCamt.join('') + camt.tail;
  const csvOut = [csv.header, ...csv.rows.map((r) => outCsv.get(r)!)].join('\r\n') + '\r\n';

  // ----- Safety: every text node is a known kept field, and nothing original leaks -----
  const KEEP = new Set(['CreDtTm', 'FrDtTm', 'ToDtTm', 'Cd', 'Ccy', 'BIC', 'Amt', 'CdtDbtInd', 'Dt', 'NbOfNtries', 'Sum', 'Sts', 'SubFmlyCd', 'Issr', 'Prtry', 'TxDtTm']);
  const REPLACED = new Set(['MsgId', 'Id', 'IBAN', 'NtryRef', 'AcctSvcrRef', 'EndToEndId', 'MndtId', 'Nm', 'Ustrd', 'AddtlTxInf', 'Ref']);
  for (const m of xmlOut.matchAll(/<(\w+)(?:\s[^>]*)?>([^<]+)</g)) {
    if (m[1] === '?xml' || KEEP.has(m[1]!) || REPLACED.has(m[1]!)) continue;
    throw new Error(`unexpected text element <${m[1]}> in the CAMT file; add it to KEEP or replace it`);
  }
  // Labels and bank wording are structure, not data: "Description:", "Recurrent SEPA direct debit", ...
  const STRUCTURE = new Set(['Recurrent', 'direct', 'sequence', 'Factuurnr.', 'Betreft', 'Kosten', 'Zakelijk', 'zakelijk', 'Betalingsverkeer', 'betalingsverkeer', 'Payment', 'Mandate', 'Creditor', 'Transaction', 'Reference', 'Description']);
  const tokens = [...replaced]
    .flatMap((t) => [t, ...t.split(/\s+/)])
    .filter((t) => t.length >= 6 && !t.endsWith(':') && !STRUCTURE.has(t))
    // Numbers are checked too (references, invoice and account numbers), except dates and amounts that are kept.
    .filter((t) => !/^[\d:/.,-]+$/.test(t) || (/^\d{8,}$/.test(t) && !/^20\d{6}$/.test(t)));
  for (const t of tokens) {
    if (xmlOut.includes(t) || csvOut.includes(t)) {
      // Only the shape of the value is printed, never the value itself.
      console.error('Lek:', xmlOut.includes(t) ? 'xml' : 'csv', t.replace(/[a-z]/gi, 'a').replace(/\d/g, '9'));
      throw new Error('an original value is still in the output; check the anonymisation');
    }
  }

  const startEnd = (rows: ExpectedTransaction[]) => [rows[0]!.bookingDate, rows.at(-1)!.bookingDate] as const;
  const opening = cents(/<Cd>OPBD<\/Cd><\/CdOrPrtry><\/Tp><Amt Ccy="EUR">([^<]+)</.exec(head)![1]!);
  const closing = cents(/<Cd>CLBD<\/Cd><\/CdOrPrtry><\/Tp><Amt Ccy="EUR">([^<]+)</.exec(head)![1]!);
  const camtExpected: ExpectedStatement = {
    format: 'camt053',
    accountIban: ownIban,
    currency: 'EUR',
    periodStart: /<FrDtTm>(\d{4}-\d\d-\d\d)/.exec(head)![1]!,
    periodEnd: /<ToDtTm>(\d{4}-\d\d-\d\d)/.exec(head)![1]!,
    openingBalanceCents: opening,
    closingBalanceCents: closing,
    transactions: expCamt,
  };
  const [csvStart, csvEnd] = startEnd(expCsv);
  const csvExpected: ExpectedStatement = {
    format: 'ing_csv',
    accountIban: ownIban,
    currency: 'EUR',
    periodStart: csvStart,
    periodEnd: csvEnd,
    openingBalanceCents: expCsv[0]!.balanceAfterCents! - expCsv[0]!.amountCents,
    closingBalanceCents: expCsv.at(-1)!.balanceAfterCents!,
    transactions: expCsv,
  };

  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, 'ing-camt053.xml'), xmlOut);
  writeFileSync(path.join(OUT, 'ing.csv'), csvOut);
  writeFileSync(path.join(OUT, 'ing-camt053.verwacht.json'), `${JSON.stringify(camtExpected, null, 2)}\n`);
  writeFileSync(path.join(OUT, 'ing-csv.verwacht.json'), `${JSON.stringify(csvExpected, null, 2)}\n`);
  console.log(`CAMT: ${expCamt.length} transacties, CSV: ${expCsv.length} transacties, ${counterIndex.size} tegenpartijen; geschreven naar ${path.relative(ROOT, OUT)}`);
}

main();
