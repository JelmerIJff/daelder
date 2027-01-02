import { describe, expect, it } from 'vitest';
import camtXml from '../../tests/fixtures/bank/ing-camt053.xml?raw';
import camtExpected from '../../tests/fixtures/bank/ing-camt053.verwacht.json';
import ingCsv from '../../tests/fixtures/bank/ing.csv?raw';
import csvExpected from '../../tests/fixtures/bank/ing-csv.verwacht.json';
import { balance, type CamtStatement, camtXml as camtOf } from '../../tests/helpers/camt';
import {
  BankFileError,
  type ParsedStatement,
  type ParsedTransaction,
  assignDedupeSequence,
  connectionWarning,
  continuityWarning,
  storedCheckWindow,
  storedPeriodWarning,
  decodeBankFile,
  dedupeKeyMaterial,
  detectBankFormat,
  heldDays,
  isStartOfDay,
  pairWithStored,
  partDayWarnings,
  partDaysWithoutBalance,
  partialDays,
  readBefore,
  sharedDays,
  statementWarnings,
  withoutTransactionsBefore,
} from './bank-statement';
import { parseBankFile } from './bank-file';
import { parseCamt053 } from './camt053';
import { parseIngCsv } from './ing-csv';

const withoutRaw = (s: ParsedStatement) => ({ ...s, transactions: s.transactions.map(({ raw: _raw, ...t }) => t) });
const bytes = (s: string) => new TextEncoder().encode(s);

/** The fixture CSV with the data rows in `keep` (indexes into the newest-first data rows). */
function csvRows(filter: (row: string, i: number) => boolean): string {
  const [header, ...rows] = ingCsv.trimEnd().split('\r\n');
  return [header, ...rows.filter(filter)].join('\r\n') + '\r\n';
}

const CSV_HEADER_NL = '"Datum";"Naam / Omschrijving";"Rekening";"Tegenrekening";"Code";"Af Bij";"Bedrag (EUR)";"Mutatiesoort";"Mededelingen";"Saldo na mutatie";"Tag"';

describe('every file in tests/fixtures/bank gives exactly the expected transactions', () => {
  it('CAMT.053', () => {
    expect(withoutRaw(parseCamt053(camtXml))).toEqual(camtExpected);
  });

  it('ING CSV (English headers)', () => {
    expect(withoutRaw(parseIngCsv(ingCsv))).toEqual(csvExpected);
  });

  it('count and sum agree with the header of the CAMT file (TxsSummry)', () => {
    const s = parseCamt053(camtXml);
    expect(s.transactions).toHaveLength(66);
    const abs = s.transactions.reduce((a, t) => a + Math.abs(t.amountCents), 0);
    expect(abs).toBe(722314);
    const credit = s.transactions.filter((t) => t.amountCents > 0);
    expect(credit).toHaveLength(4);
    expect(credit.reduce((a, t) => a + t.amountCents, 0)).toBe(508896);
  });

  it('opening balance plus all transactions is the closing balance, in both formats', () => {
    for (const s of [parseCamt053(camtXml), parseIngCsv(ingCsv)]) {
      const net = s.transactions.reduce((a, t) => a + t.amountCents, 0);
      expect(s.openingBalanceCents! + net).toBe(s.closingBalanceCents);
      expect(statementWarnings(s)).toEqual([]);
    }
  });

  it('both formats of the same period give the same dedupe keys and sequences', () => {
    const keys = (s: ParsedStatement) => {
      const seq = assignDedupeSequence(s.transactions.map((t) => dedupeKeyMaterial(s.accountIban, t)));
      return s.transactions.map((t, i) => `${dedupeKeyMaterial(s.accountIban, t)}#${seq[i]}`).sort();
    };
    const camt = keys(parseCamt053(camtXml));
    expect(new Set(camt).size).toBe(66);
    expect(keys(parseIngCsv(ingCsv))).toEqual(camt);
  });

  it('parseBankFile detects the format from the bytes', () => {
    expect(detectBankFormat(camtXml)).toBe('camt053');
    expect(detectBankFormat(ingCsv)).toBe('ing_csv');
    expect(parseBankFile(bytes(camtXml)).format).toBe('camt053');
    expect(parseBankFile(bytes(`\uFEFF${ingCsv}`)).format).toBe('ing_csv');
  });

  it('keeps the raw fields of each transaction for the audit trail', () => {
    const camt = parseCamt053(camtXml).transactions[0]!;
    expect(camt.raw).toMatchObject({ ntryRef: 'NTRY00000001', acctSvcrRef: 'SVCR00000001', proprietaryCode: '01018' });
    const csv = parseIngCsv(ingCsv).transactions.at(-1)!;
    expect(csv.raw).toMatchObject({ Code: 'DV', 'Transaction type': 'Various' });
  });
});

describe('ING CSV variants', () => {
  it('Dutch headers, Af/Bij and Dutch labels give the same result as English', () => {
    const nl = ingCsv
      .replace(/^.*\r\n/, `${CSV_HEADER_NL}\r\n`)
      .replace(/"Debit"/g, '"Af"')
      .replace(/"Credit"/g, '"Bij"')
      .replace(/Name: /g, 'Naam: ')
      .replace(/Description: /g, 'Omschrijving: ')
      .replace(/Reference: /g, 'Kenmerk: ')
      .replace(/Mandate ID: /g, 'Machtiging ID: ')
      .replace(/Creditor ID: /g, 'Incassant ID: ')
      .replace(/Value date: (\d\d)\/(\d\d)\/(\d{4})/g, 'Valutadatum: $1-$2-$3');
    const s = withoutRaw(parseIngCsv(nl));
    expect(s.transactions.map((t) => ({ ...t, description: t.description?.replace('Valutadatum', 'Value date') }))).toEqual(
      csvExpected.transactions,
    );
  });

  it('a file in chronological order gives the same transactions', () => {
    const [header, ...rows] = ingCsv.trimEnd().split('\r\n');
    const asc = [header, ...rows.reverse()].join('\r\n');
    expect(withoutRaw(parseIngCsv(asc))).toEqual(csvExpected);
  });

  it('comma separated, without balance column: no balances, no warnings', () => {
    const text = [
      '"Datum","Naam / Omschrijving","Rekening","Tegenrekening","Code","Af Bij","Bedrag (EUR)","Mutatiesoort","Mededelingen"',
      '"20260105","Klant Alfa B.V.","NL61TEST0001234567","NL90XBNK0000001001","OV","Bij","121,00","Overschrijving","Naam: Klant Alfa B.V. Omschrijving: Factuur 2026-0001 IBAN: NL90XBNK0000001001"',
      '"20260103","Winkel","NL61TEST0001234567","","BA","Af","5,5","Betaalautomaat","Pasvolgnr: 001"',
    ].join('\n');
    const s = parseIngCsv(text);
    expect(s.openingBalanceCents).toBeNull();
    expect(s.closingBalanceCents).toBeNull();
    expect(s.transactions.map((t) => [t.bookingDate, t.amountCents, t.description])).toEqual([
      ['2026-01-03', -550, 'Pasvolgnr: 001'],
      ['2026-01-05', 12100, 'Factuur 2026-0001'],
    ]);
    expect(statementWarnings(s)).toEqual([]);
  });

  it('a missing transaction shows as a balance warning, not an error', () => {
    const s = parseIngCsv(csvRows((_, i) => i !== 10));
    expect(s.transactions).toHaveLength(65);
    const w = statementWarnings(s);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ code: 'running_balance_gap' });
  });

  it.each([
    ['an unknown header', ingCsv.replace('"Amount (EUR)"', '"Bedrag"'), /kolom/],
    ['a row with too few fields', csvRows((_, i) => i < 3).replace(/;"Various";[^\r]*/, ''), /Regel 2 /],
    ['an amount with a thousands separator', ingCsv.replace('"17,76"', '"1.017,76"'), /bedrag/i],
    ['an amount as float text', ingCsv.replace('"17,76"', '"10.4"'), null],
    ['an invalid date', ingCsv.replace('"20251229"', '"20251329"'), /datum/i],
    ['an unknown debit/credit value', ingCsv.replace('"Debit"', '"Out"'), /Af\/Bij|Debit\/credit/],
    ['two accounts in one file', ingCsv.replace(/"NL61TEST0001234567";"";"DV"/, '"NL13TEST0123456789";"";"DV"'), /rekening/],
    ['an empty file', '', /leeg/],
    ['only a header', `${ingCsv.split('\r\n')[0]}\r\n`, /geen transacties/],
  ])('rejects %s', (_name, text, message) => {
    if (message === null) {
      // "10.4" is a valid amount with one decimal: 10,40.
      expect(parseIngCsv(text).transactions.at(-1)!.amountCents).toBe(-1040);
      return;
    }
    expect(() => parseIngCsv(text)).toThrow(BankFileError);
    expect(() => parseIngCsv(text)).toThrow(message);
  });
});

describe('CAMT.053 variants and broken files', () => {
  it('a file without TxsSummry and with a missing entry parses, with a balance warning', () => {
    const noSummary = camtXml.replace(/<TxsSummry>[\s\S]*?<\/TxsSummry>/, '').replace(/<Ntry><NtryRef>NTRY00000005<\/NtryRef>[\s\S]*?<\/Ntry>/, '');
    const s = parseCamt053(noSummary);
    expect(s.transactions).toHaveLength(65);
    expect(statementWarnings(s)).toEqual([expect.objectContaining({ code: 'balance_mismatch' })]);
  });

  it('entries that are not booked (PDNG) are skipped', () => {
    const pending = camtXml.replace('<NtryRef>NTRY00000005</NtryRef>', '<NtryRef>NTRY00000005</NtryRef>').replace(/(<NtryRef>NTRY00000005<\/NtryRef>[\s\S]*?<Sts>)BOOK/, '$1PDNG');
    const s = parseCamt053(pending.replace(/<TxsSummry>[\s\S]*?<\/TxsSummry>/, ''));
    expect(s.transactions).toHaveLength(65);
  });

  it('camt.053.001.08: Sts/Cd, Cdtr/Pty/Nm and DtTm are read too', () => {
    const v8 = camtXml
      .replace(/camt\.053\.001\.02/g, 'camt.053.001.08')
      .replace(/<Sts>BOOK<\/Sts>/g, '<Sts><Cd>BOOK</Cd></Sts>')
      .replace(/<Cdtr><Nm>([^<]*)<\/Nm>/g, '<Cdtr><Pty><Nm>$1</Nm></Pty>')
      .replace(/<Dbtr><Nm>([^<]*)<\/Nm>/g, '<Dbtr><Pty><Nm>$1</Nm></Pty>')
      .replace(/<BookgDt><Dt>([^<]*)<\/Dt><\/BookgDt>/g, '<BookgDt><DtTm>$1T10:00:00</DtTm></BookgDt>');
    const s = withoutRaw(parseCamt053(v8));
    expect(s.transactions.map((t) => [t.bookingDate, t.counterpartyName])).toEqual(camtExpected.transactions.map((t) => [t.bookingDate, t.counterpartyName]));
  });

  it('a structured creditor reference becomes the payment reference', () => {
    const s = parseCamt053(camtXml);
    const withRef = s.transactions.filter((t) => t.paymentReference);
    expect(withRef.length).toBe(camtExpected.transactions.filter((t) => t.paymentReference).length);
  });

  it('entities and namespace prefixes are decoded', () => {
    const prefixed = camtXml
      .replace('xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"', 'xmlns:c="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"')
      .replace(/<(\/?)([A-Z][A-Za-z]*)/g, '<$1c:$2')
      .replace('Klant Alfa B.V.', 'Klant Alfa &amp; Zn B.V.');
    const s = parseCamt053(prefixed);
    expect(s.transactions).toHaveLength(66);
    expect(s.transactions.some((t) => t.counterpartyName === 'Klant Alfa & Zn B.V.')).toBe(true);
  });

  it.each([
    ['truncated XML', camtXml.slice(0, 5000), /XML/],
    ['a count that does not match the header', camtXml.replace('<NbOfNtries>66</NbOfNtries>', '<NbOfNtries>67</NbOfNtries>'), /aantal/],
    ['a sum that does not match the header', camtXml.replace('<Sum>7223.14</Sum>', '<Sum>7223.15</Sum>'), /som/],
    ['another currency', camtXml.replace('<Ccy>EUR</Ccy>', '<Ccy>USD</Ccy>'), /EUR/],
    ['an amount with three decimals', camtXml.replace('<Amt Ccy="EUR">22.56</Amt>', '<Amt Ccy="EUR">22.565</Amt>'), /bedrag/i],
    ['a negative amount (the sign is in CdtDbtInd)', camtXml.replace('<Amt Ccy="EUR">22.56</Amt>', '<Amt Ccy="EUR">-22.56</Amt>'), /negatief/],
    ['a missing closing balance', camtXml.replace('<Cd>CLBD</Cd>', '<Cd>XXXX</Cd>'), /eindsaldo/],
    ['another message type', camtXml.replace(/BkToCstmrStmt/g, 'BkToCstmrAcctRpt'), /CAMT\.053/],
    ['an invalid booking date', camtXml.replace('<BookgDt><Dt>2025-01-02</Dt>', '<BookgDt><Dt>2025-02-30</Dt>'), /datum/i],
  ])('rejects %s', (_name, text, message) => {
    expect(() => parseCamt053(text)).toThrow(BankFileError);
    expect(() => parseCamt053(text)).toThrow(message);
  });

  it('two statements of the same account in one file are merged; a gap between them is an error', () => {
    const [head, rest] = [camtXml.slice(0, camtXml.indexOf('<Stmt>')), camtXml.slice(camtXml.indexOf('<Stmt>'))];
    const stmt = rest.slice(0, rest.indexOf('</Stmt>') + '</Stmt>'.length);
    const tail = rest.slice(rest.indexOf('</Stmt>') + '</Stmt>'.length);
    // Second statement: same period shifted to 2026, opening = closing of the first.
    const second = stmt
      .replace(/2025-/g, '2026-')
      .replace(/2024-12-31/g, '2025-12-31')
      .replace(/<Amt Ccy="EUR">1586\.51<\/Amt>/g, '<Amt Ccy="EUR">4541.29</Amt>')
      .replace(/<Cd>CLBD<\/Cd><\/CdOrPrtry><\/Tp><Amt Ccy="EUR">4541\.29/, '<Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">7496.07')
      .replace(/NTRY0/g, 'NTRY1');
    const merged = parseCamt053(head + stmt + second + tail);
    expect(merged.transactions).toHaveLength(132);
    expect(merged.periodStart).toBe('2025-01-01');
    expect(merged.periodEnd).toBe('2026-12-31');
    expect(merged.openingBalanceCents).toBe(158651);
    expect(merged.closingBalanceCents).toBe(749607);
    // The newest statement first gives the same result.
    expect(parseCamt053(head + second + stmt + tail)).toEqual(merged);
    const gap = second.replace('<Amt Ccy="EUR">4541.29</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-01-01</Dt>', '<Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-01-01</Dt>');
    expect(() => parseCamt053(head + stmt + gap + tail)).toThrow(/sluit niet aan/);
  });
});

describe('CAMT.053 as other banks write it (B278)', () => {
  const ACCOUNT = 'NL13TEST0123456789';
  const A = 'NL02XBNK0000000001';
  const B = 'NL02XBNK0000000002';
  const read = (s: Partial<CamtStatement>) => parseCamt053(camtOf([{ account: ACCOUNT, from: '2026-11-02', openingCents: 1000, ...s }]));

  it('reads every NtryDtls block of an entry, not only the first', () => {
    const entry = (ibans: [string, string]) =>
      read({ txs: [{ date: '2026-11-02', amountCents: -300, blocks: [[{ amountCents: 100, name: 'Huur BV', iban: ibans[0], description: 'Huur' }], [{ amountCents: 200, name: 'Huur BV', iban: ibans[1], description: 'Service' }]] }] }).transactions[0]!;
    // One counterparty when both blocks have the same account, as with two parts in one block.
    expect(entry([A, A])).toMatchObject({ amountCents: -300, counterpartyName: 'Huur BV', counterpartyIban: A, description: 'Huur; Service', raw: { details: '2' } });
    expect(entry([A, B])).toMatchObject({ amountCents: -300, counterpartyName: null, counterpartyIban: null, description: 'Huur; Service' });
  });

  // The balances and the period of a statement are in the days of the bank, so a time with a zone is not converted (B278).
  it.each([
    ['UTC, late in the evening', '2026-11-02T23:30:00Z', '2026-11-02'],
    ['UTC, with milliseconds', '2026-07-01T22:30:00.000Z', '2026-07-01'],
    ['the offset of the Netherlands', '2026-11-02T00:30:00+01:00', '2026-11-02'],
    ['another offset', '2026-11-02T20:00:00-05:00', '2026-11-02'],
    ['no zone', '2026-11-02T23:30:00', '2026-11-02'],
  ])('a booking date with a time gives the day as the bank writes it: %s', (_n, dateTime, expected) => {
    const s = read({ from: '2026-07-01', to: '2026-11-30', txs: [{ date: '2026-11-02', dateTime, amountCents: 100 }] });
    expect(s.transactions[0]!.bookingDate).toBe(expected);
  });

  it('a period with a time gives the days as the bank writes them', () => {
    const s = read({ from: '2026-10-01', to: '2026-10-31', period: { from: '2026-10-01T00:00:00+02:00', to: '2026-10-31T23:59:59+01:00' } });
    expect([s.periodStart, s.periodEnd]).toEqual(['2026-10-01', '2026-10-31']);
    expect(read({ period: { from: '2026-11-02T00:00:00Z', to: '2026-11-02T23:59:59Z' } })).toMatchObject({ periodStart: '2026-11-02', periodEnd: '2026-11-02' });
  });

  it.each(['2026-02-30T10:00:00Z', '2026-13-01T10:00:00'])('refuses a date with a time that does not exist: %s', (dateTime) => {
    expect(() => read({ txs: [{ date: '2026-11-02', dateTime, amountCents: 100 }] })).toThrow(/Ongeldige boekdatum/);
  });

  it('a statement with PRCD and CLBD, without entries or a period, has no transactions', () => {
    const empty = (previous: string, closing: string) => read({ from: previous, to: closing, period: null, opening: { code: 'PRCD', date: previous } });
    expect(empty('2026-10-30', '2026-11-02')).toMatchObject({ periodStart: '2026-10-31', periodEnd: '2026-11-02', openingBalanceCents: 1000, closingBalanceCents: 1000, transactions: [] });
    // Both balances of the same day: that day.
    expect(empty('2026-11-02', '2026-11-02')).toMatchObject({ periodStart: '2026-11-02', periodEnd: '2026-11-02' });
  });

  it('a batch whose parts do not add up to the entry counts for the amount of the entry', () => {
    const s = read({ txs: [{ date: '2026-11-02', amountCents: 300, blocks: [[{ amountCents: 100, iban: A, description: 'Een' }, { amountCents: 150, iban: B, description: 'Twee' }]] }] });
    expect(s.transactions).toHaveLength(1);
    expect(s.transactions[0]).toMatchObject({ amountCents: 300, counterpartyIban: null, description: 'Een; Twee' });
    expect(statementWarnings(s)).toEqual([]);
  });

  it('the direction of a reversal is that of CdtDbtInd, not turned around by RvslInd', () => {
    const s = read({ txs: [{ date: '2026-11-02', amountCents: 2500, name: 'Energie NV', iban: A, reversal: true }] });
    expect(s.transactions[0]).toMatchObject({ amountCents: 2500 });
    expect(statementWarnings(s)).toEqual([]);
  });

  const details = (parts: string) => `<NtryDtls>${parts}</NtryDtls>`;
  const one = (amountCents: number, rest: string) => read({ txs: [{ date: '2026-11-02', amountCents, rest }] }).transactions[0]!;

  it('the counter account that is not an IBAN is in Othr (Rabobank, Volksbank)', () => {
    const party = (id: string) => `<TxDtls><RltdPties><Cdtr><Nm>Spaarbank Zuid</Nm></Cdtr><CdtrAcct><Id><Othr><Id>${id}</Id></Othr></Id></CdtrAcct></RltdPties></TxDtls>`;
    const t = one(-2500, details(party('123456789')));
    expect(t).toMatchObject({ counterpartyName: 'Spaarbank Zuid', counterpartyIban: '123456789' });
    // The same transaction as one that was read before, without the account.
    expect(dedupeKeyMaterial(ACCOUNT, t)).toBe(dedupeKeyMaterial(ACCOUNT, { ...t, counterpartyIban: null }));
    expect(one(-2500, details(party('NOTPROVIDED'))).counterpartyIban).toBeNull();
    // Two of these in a batch are two counterparties.
    expect(one(-2500, details(party('123456789') + party('987654321')))).toMatchObject({ counterpartyName: null, counterpartyIban: null });
  });

  it('amounts and sums with more decimals count when those are zeros (Rabobank)', () => {
    const summary = (sum: string, net: string, direction = 'DBIT') =>
      `<TxsSummry><TtlNtries><NbOfNtries>2</NbOfNtries><Sum>${sum}</Sum><TtlNetNtryAmt>${net}</TtlNetNtryAmt><CdtDbtInd>${direction}</CdtDbtInd></TtlNtries></TxsSummry>`;
    const txs = [{ date: '2026-11-02', amountCents: -1050, amountText: '10.50000' }, { date: '2026-11-02', amountCents: 200, amountText: '2' }];
    expect(read({ txs, summary: summary('12.50000000000000000', '8.5000') }).transactions.map((t) => t.amountCents)).toEqual([-1050, 200]);
    expect(() => read({ txs: [{ ...txs[0]!, amountText: '10.50001' }] })).toThrow(/Ongeldig bedrag/);
    expect(() => read({ txs, summary: summary('12.505', '8.50') })).toThrow(/Ongeldig totaal/);
    // The net total straight under TtlNtries is checked as the one in TtlNetNtry is.
    expect(() => read({ txs, summary: summary('12.50', '8.51') })).toThrow(/netto totaal/);
    expect(() => read({ txs, summary: summary('12.50', '8.50', 'CRDT') })).toThrow(/netto totaal/);
  });

  it('the creditor id is that of the party that collects a direct debit, and no id of anyone else (Rabobank)', () => {
    const ID = 'NL00ZZZ000000000000';
    const id = (scheme: string | null, value = ID) => `<Id><PrvtId><Othr><Id>${value}</Id>${scheme ? `<SchmeNm><Prtry>${scheme}</Prtry></SchmeNm>` : ''}</Othr></PrvtId></Id>`;
    const creditorId = (amountCents: number, parties: string) => one(amountCents, details(`<TxDtls><RltdPties>${parties}</RltdPties></TxDtls>`)).raw.creditorId;
    const proprietary = (type: string, scheme: string | null) => `<Prtry><Tp>${type}</Tp><Pty><Nm>Energie NV</Nm>${id(scheme)}</Pty></Prtry>`;
    const creditor = (more = '') => `<Cdtr><Nm>Energie NV</Nm>${more}</Cdtr>`;
    expect(creditorId(-100, creditor(id('SEPA')))).toBe(ID);
    expect(creditorId(-100, `<Cdtr><Pty><Nm>Energie NV</Nm>${id('SEPA')}</Pty></Cdtr>`)).toBe(ID);
    // That of an organisation counts when it says it is this identifier, or says nothing. Not as a customer number.
    const other = (scheme: string, value = ID) => `<Othr><Id>${value}</Id>${scheme && `<SchmeNm>${scheme}</SchmeNm>`}</Othr>`;
    const organisation = (...others: string[]) => creditor(`<Id><OrgId>${others.join('')}</OrgId></Id>`);
    for (const scheme of ['', '<Prtry>SEPA</Prtry>', '<Cd>SEPA</Cd>']) expect(creditorId(-100, organisation(other(scheme)))).toBe(ID);
    for (const scheme of ['<Cd>CUST</Cd>', '<Prtry>CUST</Prtry>']) expect(creditorId(-100, organisation(other(scheme)))).toBeUndefined();
    expect(creditorId(-100, organisation(other('<Cd>CUST</Cd>', '12345'), other('<Prtry>SEPA</Prtry>')))).toBe(ID);
    expect(creditorId(-100, creditor() + proprietary('CreditorSchemeIdentification', 'SEPA'))).toBe(ID);
    // A private id that does not say it is this one, or of another party.
    expect(creditorId(-100, creditor(id(null)))).toBeUndefined();
    expect(creditorId(-100, creditor() + proprietary('UltimateDebtor', null))).toBeUndefined();
    expect(creditorId(-100, creditor() + proprietary('UltimateDebtor', 'SEPA'))).toBeUndefined();
    expect(creditorId(-100, `${creditor()}<UltmtDbtr><Nm>Klant Alfa</Nm>${id('SEPA')}</UltmtDbtr>`)).toBeUndefined();
    // A receipt: the creditor is the account holder, and the debtor someone who pays.
    expect(creditorId(100, creditor(id('SEPA')) + proprietary('CreditorSchemeIdentification', 'SEPA'))).toBeUndefined();
    expect(creditorId(100, `<Dbtr><Nm>Klant Alfa</Nm>${id('SEPA')}</Dbtr>`)).toBeUndefined();
    expect(creditorId(100, `<Dbtr><Nm>Klant Alfa</Nm><Id><OrgId><Othr><Id>${ID}</Id></Othr></OrgId></Id></Dbtr>`)).toBeUndefined();
  });

  describe.each([
    ['in TtlNetNtry', (net: string, direction: string) => `<TtlNetNtry><Amt>${net}</Amt>${direction}</TtlNetNtry>`],
    ['straight under TtlNtries', (net: string, direction: string) => `<TtlNetNtryAmt>${net}</TtlNetNtryAmt>${direction}`],
  ])('a net total %s, without a number or a sum', (form, xml) => {
    const readNet = (net: string, direction: string, amountCents = -850) => () =>
      read({ txs: [{ date: '2026-11-02', amountCents }], summary: `<TxsSummry><TtlNtries>${xml(net, direction && `<CdtDbtInd>${direction}</CdtDbtInd>`)}</TtlNtries></TxsSummry>` }).transactions;

    it.each([
      ['8.50', 'DBIT', -850],
      ['8.50000', 'DBIT', -850],
      ['8.50', 'CRDT', 850],
      // With a minus sign the direction says nothing more.
      ['-8.50', 'DBIT', -850],
      ['-8.50', 'CRDT', -850],
      ['-8.50', '', -850],
      // No number at all.
      ['8,50', 'DBIT', -850],
      ['', 'DBIT', -850],
      ['onbekend', 'DBIT', -850],
    ])('"%s" %s over %i is read', (net, direction, amountCents) => {
      expect(readNet(net, direction, amountCents)()).toHaveLength(1);
    });

    it.each([
      ['-99.50', 'DBIT', -11950],
      ['99.50', 'DBIT', -11950],
      ['8.50', 'CRDT', -850],
      ['8.50', 'DBIT', 850],
      ['8.505', 'DBIT', -850],
      ['-8.505', 'DBIT', -850],
    ])('"%s" %s over %i is refused', (net, direction, amountCents) => {
      expect(readNet(net, direction, amountCents)).toThrow(/netto totaal/);
    });

    it('without a direction it is read only where the direction is a field of its own', () => {
      if (form === 'in TtlNetNtry') expect(readNet('8.50', '')).toThrow(/netto totaal/);
      else expect(readNet('8.50', '')()).toHaveLength(1);
    });
  });

  // The key recognises what was read before, so what a file gives for it stays the same (B282).
  it('an account in Othr is shown and never in the key, so a transaction that was read without it is the same one', () => {
    const party = (role: 'Dbtr' | 'Cdtr', acct: string, name = 'Spaarbank Zuid') => `<${role}>${name ? `<Nm>${name}</Nm>` : ''}</${role}><${role}Acct><Id>${acct}</Id></${role}Acct>`;
    const other = (value: string) => `<Othr><Id>${value}</Id></Othr>`;
    const tx = (...parties: string[]) => one(-2500, details(parties.map((p) => `<TxDtls><RltdPties>${p}</RltdPties></TxDtls>`).join('')));
    const key = (iban: string | null) => dedupeKeyMaterial(ACCOUNT, { bookingDate: '2026-11-02', amountCents: -2500, counterpartyIban: iban });
    // Each with the IBAN that was read for it before.
    for (const [t, before] of [
      [tx(party('Cdtr', other('123456789'))), null],
      [tx(party('Cdtr', other(A))), null],
      [tx(party('Cdtr', other('123456789')), party('Cdtr', other('987654321'))), null],
      [tx(party('Cdtr', other('123456789'), '') + party('Dbtr', `<IBAN>${A}</IBAN>`)), A],
    ] as const) {
      expect(dedupeKeyMaterial(ACCOUNT, t)).toBe(key(before));
      expect(pairWithStored([before], [t.counterpartyIban])).toEqual([0]);
    }
    // One that looks like an IBAN is kept with the source fields only.
    expect(tx(party('Cdtr', other(A)))).toMatchObject({ counterpartyIban: null, raw: { counterAccount: A } });
  });

  it('a batch without its parts keeps the number of payments and its reference (Rabobank, ABN AMRO)', () => {
    const t = one(-5000, `${details('<Btch><PmtInfId>SALARIS-11</PmtInfId><NbOfTxs>3</NbOfTxs></Btch>')}<AddtlNtryInf>Verzamelbetaling</AddtlNtryInf>`);
    expect(t).toMatchObject({ amountCents: -5000, counterpartyName: null, counterpartyIban: null, description: 'Verzamelbetaling', raw: { batchReference: 'SALARIS-11', batchCount: '3' } });
    // An empty one, as Triodos writes it for a single payment.
    expect(one(-5000, details('<Btch></Btch><TxDtls></TxDtls>')).raw).toEqual({});
  });

  it('the text of an entry comes from AddtlTxInf with an empty RmtInf (Triodos), or from AddtlNtryInf without NtryDtls', () => {
    expect(one(-100, details('<TxDtls><RmtInf></RmtInf><AddtlTxInf>Rente derde kwartaal</AddtlTxInf></TxDtls>')).description).toBe('Rente derde kwartaal');
    expect(one(-100, '<AddtlNtryInf>Kosten rekening</AddtlNtryInf>')).toMatchObject({ description: 'Kosten rekening', counterpartyName: null, counterpartyIban: null });
  });

  it('a reversed direct debit keeps the creditor as the counterparty (Rabobank)', () => {
    expect(one(2500, details(`<TxDtls><RltdPties><Cdtr><Nm>Energie NV</Nm></Cdtr><CdtrAcct><Id><IBAN>${A}</IBAN></Id></CdtrAcct></RltdPties></TxDtls>`))).toMatchObject({ amountCents: 2500, counterpartyName: 'Energie NV', counterpartyIban: A });
  });

  it('other balances next to OPBD and CLBD change nothing (Rabobank, ABN AMRO)', () => {
    const more = [balance('PRCD', 1000, '2026-11-01'), balance('CLAV', 99_999, '2026-11-02'), balance('FWAV', 88_888, '2026-11-03'), balance('FWAV', 77_777, '2026-11-04'), balance('ITBD', 5, '2026-11-02')].join('');
    expect(read({ period: null, summary: more, txs: [{ date: '2026-11-02', amountCents: 100 }] })).toMatchObject({ periodStart: '2026-11-02', periodEnd: '2026-11-02', openingBalanceCents: 1000, closingBalanceCents: 1100 });
  });

  it('a statement per day, also for days without entries, and one that is split over pages are one statement', () => {
    const days = [
      { account: ACCOUNT, from: '2026-11-02', openingCents: 1000, period: null, txs: [{ date: '2026-11-02', amountCents: 100 }] },
      { account: ACCOUNT, from: '2026-11-03', openingCents: 1100, period: null },
      // Two pages of one day.
      { account: ACCOUNT, from: '2026-11-04', openingCents: 1100, period: null, txs: [{ date: '2026-11-04', amountCents: -300 }] },
      { account: ACCOUNT, from: '2026-11-04', openingCents: 800, period: null, txs: [{ date: '2026-11-04', amountCents: 50 }] },
    ];
    expect(parseCamt053(camtOf(days))).toMatchObject({ periodStart: '2026-11-02', periodEnd: '2026-11-04', openingBalanceCents: 1000, closingBalanceCents: 850, transactions: [{ amountCents: 100 }, { amountCents: -300 }, { amountCents: 50 }] });
  });

  it('without FrToDt the period runs from the date of OPBD to that of CLBD', () => {
    const s = read({ from: '2026-11-01', to: '2026-11-30', period: null, txs: [{ date: '2026-11-05', amountCents: 100 }] });
    expect(s).toMatchObject({ periodStart: '2026-11-01', periodEnd: '2026-11-30', openingBalanceCents: 1000, closingBalanceCents: 1100 });
  });
});

describe('decoding and detection', () => {
  it('reads UTF-8 with or without BOM and falls back to Windows-1252', () => {
    expect(decodeBankFile(bytes('\uFEFFabc'))).toBe('abc');
    expect(decodeBankFile(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))).toBe('Café');
  });

  it('refuses an unknown file', () => {
    expect(() => parseBankFile(bytes('%PDF-1.4'))).toThrow(BankFileError);
    expect(() => detectBankFormat('hello')).toThrow(/CAMT\.053.*CSV/);
  });
});

describe('import start date and continuity', () => {
  it('skips transactions before the import start date and moves the opening balance', () => {
    const s = parseCamt053(camtXml);
    const r = withoutTransactionsBefore(s, '2025-07-01');
    expect(r.skipped).toBe(s.transactions.filter((t) => t.bookingDate < '2025-07-01').length);
    expect(r.statement.periodStart).toBe('2025-07-01');
    const skippedSum = s.transactions.filter((t) => t.bookingDate < '2025-07-01').reduce((a, t) => a + t.amountCents, 0);
    expect(r.statement.openingBalanceCents).toBe(158651 + skippedSum);
    expect(statementWarnings(r.statement)).toEqual([]);
    expect(withoutTransactionsBefore(s, null)).toEqual({ statement: s, skipped: 0 });
    expect(withoutTransactionsBefore(s, '2024-01-01').skipped).toBe(0);
  });

  it('a file that ends before the import start date only keeps a balance when it reaches that date', () => {
    const s = parseCamt053(camtXml);
    // The file ends on 2025-12-31.
    expect(withoutTransactionsBefore(s, '2026-01-01').statement).toMatchObject({ periodStart: '2026-01-01', openingBalanceCents: 454129, closingBalanceCents: 454129, transactions: [] });
    expect(withoutTransactionsBefore(s, '2026-01-02')).toMatchObject({ skipped: 66, statement: { periodStart: '2026-01-02', openingBalanceCents: null, closingBalanceCents: null, transactions: [] } });
  });

  it.each([
    ['connects', { periodStart: '2025-01-01', openingBalanceCents: 1000 }, 250, { periodStart: '2025-02-01', openingBalanceCents: 1250 }, null],
    ['does not connect', { periodStart: '2025-01-01', openingBalanceCents: 1000 }, 250, { periodStart: '2025-02-01', openingBalanceCents: 1200 }, -50],
    ['earlier file without balances', { periodStart: '2025-01-01', openingBalanceCents: null }, 250, { periodStart: '2025-02-01', openingBalanceCents: 1200 }, undefined],
  ] as const)('continuity: %s', (_n, earlier, sumBetween, later, difference) => {
    const w = continuityWarning({ earlier, storedSumBetweenCents: sumBetween, later });
    if (difference === null || difference === undefined) expect(w).toBeNull();
    else expect(w).toMatchObject({ code: 'continuity_mismatch', differenceCents: difference });
  });
});

describe('stored period check', () => {
  it('a CAMT file is checked over its whole period', () => {
    const w = storedCheckWindow(parseCamt053(camtXml))!;
    expect(w).toEqual({ from: '2025-01-01', to: '2025-12-31', expectedNetCents: 454129 - 158651 });
  });

  it('a CSV file only over the days strictly between its first and last day', () => {
    const s = parseIngCsv(ingCsv);
    const w = storedCheckWindow(s)!;
    const first = s.transactions[0]!.bookingDate;
    const last = s.transactions.at(-1)!.bookingDate;
    expect(w.from > first && w.to < last).toBe(true);
    const inside = s.transactions.filter((t) => t.bookingDate >= w.from && t.bookingDate <= w.to).reduce((a, t) => a + t.amountCents, 0);
    expect(w.expectedNetCents).toBe(inside);
    expect(storedPeriodWarning({ window: w, storedSumCents: inside })).toBeNull();
  });

  it.each([
    ['one transaction too few stored', -50],
    ['one transaction stored twice', 50],
  ] as const)('%s', (_n, difference) => {
    const window = { from: '2025-01-01', to: '2025-12-31', expectedNetCents: 500 };
    expect(storedPeriodWarning({ window, storedSumCents: 500 + difference })).toMatchObject({ code: 'stored_balance_mismatch', differenceCents: difference });
  });

  it('a file without balances, or a CSV of one day, cannot be checked; days without transactions in between count as 0', () => {
    const s = parseCamt053(camtXml);
    expect(storedCheckWindow({ ...s, openingBalanceCents: null })).toBeNull();
    expect(storedCheckWindow(parseIngCsv(csvRows((_, i) => i < 1)))).toBeNull();
    const twoDays = parseIngCsv(csvRows((_, i) => i < 2));
    expect(storedCheckWindow(twoDays)).toMatchObject({ expectedNetCents: 0 });
  });
});

describe('files that each hold a part of a day (B246)', () => {
  const DAY = '2026-11-02';
  // With a transaction on its first and on its last day, unless `days` says otherwise.
  const file = (periodStart: string, periodEnd: string, openingBalanceCents: number | null, closingBalanceCents: number | null, days: string[] = [periodStart, periodEnd]) => ({ periodStart, periodEnd, openingBalanceCents, closingBalanceCents, days });
  const part = (opening: number | null, closing: number | null) => file(DAY, DAY, opening, closing);
  const morning = part(1000, 950);
  const evening = part(950, 900);
  const inAnyOrder = <T,>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((x, i) => inAnyOrder([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));

  it('one goes on where the other one ends, on the same day and in either order', () => {
    expect(sharedDays(evening, [morning])).toEqual([DAY]);
    expect(sharedDays(morning, [evening])).toEqual([DAY]);
    const october = file('2026-10-20', DAY, 1200, 950);
    expect(sharedDays(evening, [october])).toEqual([DAY]);
    expect(sharedDays(october, [evening])).toEqual([DAY]);
    // At its first and at its last day.
    expect(sharedDays(file(DAY, '2026-11-20', 950, 700), [part(700, 600), morning, file('2026-11-20', '2026-11-30', 700, 650)])).toEqual([DAY, '2026-11-20']);
  });

  it('the same file again shares no day, and the same part next to another one does', () => {
    expect(sharedDays(morning, [morning])).toEqual([]);
    // Without a net amount a file goes on from itself.
    expect(sharedDays(part(950, 950), [part(950, 950)])).toEqual([]);
    expect(sharedDays(evening, [morning, evening])).toEqual([DAY]);
  });

  it('a file without a transaction on that day holds no part of it', () => {
    // Downloaded in the morning, before anything of that day was on it.
    expect(sharedDays(evening, [file('2026-10-20', DAY, 1200, 950, ['2026-10-20'])])).toEqual([]);
    expect(sharedDays(file('2026-10-20', DAY, 1200, 950, ['2026-10-20']), [evening])).toEqual([]);
    // A file from before the start of the books, of which only the balance of the first day is left.
    const before = file(DAY, DAY, 1000, 1000, []);
    expect(sharedDays(file(DAY, '2026-11-30', 1000, 900), [before])).toEqual([]);
    expect(sharedDays(part(1000, 950), [before])).toEqual([]);
    // The other way round: the later file starts on the day but has nothing on it.
    expect(sharedDays(file(DAY, '2026-11-30', 950, 900, ['2026-11-30']), [morning])).toEqual([]);
  });

  it('whole days, other days, or no balance: no day is shared', () => {
    expect(sharedDays(part(1000, 900), [morning, evening])).toEqual([]);
    expect(sharedDays(file('2026-11-03', '2026-11-30', 950, 900), [morning])).toEqual([]);
    expect(sharedDays(file(DAY, '2026-11-30', 1000, 900), [file('2026-10-01', DAY, 1200, 950)])).toEqual([]);
    expect(sharedDays(part(null, null), [morning, part(null, null)])).toEqual([]);
    expect(sharedDays(evening, [])).toEqual([]);
  });

  // Another import with the whole day does not show that a skipped transaction is the same payment: its balances can
  // fit by chance. So a part keeps its warning, also when nothing is missing (B246, B282).
  it('a day stays shared with a part that goes on from it, also next to an import of the whole day, in any order', () => {
    const whole = { ...part(1000, 850), days: [DAY, DAY, DAY] };
    for (const others of inAnyOrder([morning, whole, part(900, 850)])) expect(sharedDays(evening, others)).toEqual([DAY]);
    // The first of three parts comes back to its opening balance, so the first two together look like a whole day.
    const loop = part(1000, 1000);
    const [second, third] = [part(1000, 1020), part(1020, 1040)];
    for (const others of inAnyOrder([loop, second])) expect(sharedDays(third, others)).toEqual([DAY]);
    for (const others of inAnyOrder([loop, third])) expect(sharedDays(second, others)).toEqual([DAY]);
    // A statement without transactions changes nothing, wherever it comes.
    for (const others of inAnyOrder([part(1030, 1050), file(DAY, DAY, 1000, 1000, []), loop])) expect(sharedDays(part(1030, 1000), others)).toEqual([DAY]);
  });

  it('a first part is checked over its day, also when an earlier import has more of that day: it does not fit what is stored', () => {
    const statement = (amounts: number[]) => parseCamt053(camtOf([{ account: 'NL13TEST0123456789', from: DAY, openingCents: 1000, txs: amounts.map((amountCents) => ({ date: DAY, amountCents })) }]));
    const [whole, first] = [statement([50, 50]), statement([50])];
    const days = partialDays({ ...first, days: [DAY] }, [{ ...whole, days: [DAY, DAY] }]);
    expect(days).toEqual([]);
    expect(storedPeriodWarning({ window: storedCheckWindow(first, days)!, storedSumCents: 100 })).toMatchObject({ code: 'stored_balance_mismatch', differenceCents: 50 });
  });

  it('a file without balances that has the first rows of a day is an older export, not another part (B282)', () => {
    const row = (amountCents: number, more: Partial<ParsedTransaction> = {}) => ({ amountCents, counterpartyIban: null, counterpartyName: 'Cloudhost Noord', description: 'Abonnement', ...more });
    const stored = [row(-50), row(-70), row(-50)];
    expect(isStartOfDay([row(-50), row(-70)], stored)).toBe(true);
    expect(isStartOfDay([row(-50)], stored)).toBe(true);
    expect(isStartOfDay([row(-70), row(-50)], stored)).toBe(false);
    expect(isStartOfDay([row(-50, { description: 'Iets anders' })], stored)).toBe(false);
    expect(isStartOfDay([...stored, row(-10)], stored)).toBe(false);
    expect(isStartOfDay([], stored)).toBe(false);
  });

  it('without balances the numbers of the first and the last day tell a part from an overlap (B282)', () => {
    const csv = file(DAY, '2026-11-05', null, null, [DAY, DAY, '2026-11-03', '2026-11-05']);
    const stored = (n: Record<string, number>) => (day: string) => n[day] ?? 0;
    expect(partDaysWithoutBalance(csv, stored({ [DAY]: 3, '2026-11-03': 9, '2026-11-05': 1 }))).toEqual([DAY]);
    expect(partDaysWithoutBalance(csv, stored({ [DAY]: 2, '2026-11-05': 2 }))).toEqual(['2026-11-05']);
    expect(partDaysWithoutBalance({ ...csv, openingBalanceCents: 0 }, stored({ [DAY]: 3 }))).toEqual([]);
  });

  it('keeps per day the number and the sum of the transactions, and knows the same file without balances by them (B282)', () => {
    const tx = (bookingDate: string, amountCents: number) => ({ bookingDate, amountCents });
    const held = heldDays([tx('2026-11-03', 10), tx(DAY, -50), tx(DAY, 20)]);
    expect(held).toEqual([{ date: DAY, count: 2, cents: -30 }, { date: '2026-11-03', count: 1, cents: 10 }]);
    expect(heldDays([])).toEqual([]);
    const csv = { ...file(DAY, '2026-11-03', null, null), held };
    expect(readBefore(csv, { ...csv })).toBe(true);
    expect(readBefore(csv, { ...csv, held: heldDays([tx(DAY, -30), tx('2026-11-03', 10)]) })).toBe(false);
    expect(readBefore(csv, { ...csv, held: null })).toBe(true);
    expect(readBefore(csv, { ...csv, periodEnd: '2026-11-04' })).toBe(false);
    // The same balances with other transactions in between is not the same file either.
    expect(readBefore({ ...morning, held }, { ...morning, held })).toBe(true);
    expect(readBefore({ ...morning, held }, { ...morning, held: [] })).toBe(false);
    expect(readBefore({ ...morning, held }, { ...morning, held: null })).toBe(true);
  });

  it('warns about what was skipped on a shared day, as something that may be wrong', () => {
    const skipped = [{ bookingDate: '2026-11-01', amountCents: -9900 }, { bookingDate: DAY, amountCents: -5000 }, { bookingDate: DAY, amountCents: 1250 }];
    expect(partDayWarnings([DAY], skipped)).toEqual([
      {
        code: 'part_day_duplicate',
        message:
          'Dit bestand en een eerder bestand lijken elk een deel van 02-11-2026 te bevatten. Van die dag zijn 2 transacties overgeslagen als dubbel (EUR -50,00 en EUR 12,50), maar het kunnen ook andere betalingen zijn met hetzelfde bedrag en dezelfde tegenrekening. ' +
          'Vergelijk het saldo van die dag met je bank. Ontbreekt er iets, importeer dan een bestand waar die hele dag in staat, of de zip van de bank.',
      },
    ]);
    expect(partDayWarnings([DAY], skipped.slice(0, 2))[0]!.message).toContain('Van die dag is 1 transactie van EUR -50,00 overgeslagen als dubbel, maar het kan ook een andere betaling zijn');
    expect(partDayWarnings([DAY], skipped.slice(0, 1))).toEqual([]);
    expect(partDayWarnings([], skipped)).toEqual([]);
    const withoutBalance = partDayWarnings([DAY], skipped, false)[0]!.message;
    expect(withoutBalance).toContain('Vergelijk de transacties van die dag met die bij je bank. Ontbreekt er iets, importeer dan een bestand waar die hele dag in staat.');
    expect(withoutBalance).not.toContain('saldo');
    // Money in and out is not added up, and a long list is cut off.
    const many = [5000, -5000, 100, 200, 300, 400].map((amountCents) => ({ bookingDate: DAY, amountCents }));
    expect(partDayWarnings([DAY], many)[0]!.message).toContain('zijn 6 transacties overgeslagen als dubbel (EUR 50,00, EUR -50,00, EUR 1,00, EUR 2,00 en nog 2), maar');
  });
});

describe('a file that goes on where another one stopped, in the middle of a day (B277)', () => {
  const file = (periodStart: string, periodEnd: string, openingBalanceCents: number | null, closingBalanceCents: number | null) => ({ periodStart, periodEnd, openingBalanceCents, closingBalanceCents });
  /** What is stored, as [day, amount]. */
  const stored = (...list: [string, number][]) => (from: string, before: string) => list.reduce((a, [day, cents]) => (day >= from && day < before ? a + cents : a), 0);
  // October stops halfway 31 October, after a payment of 50 on that day; November has another 20 on it.
  const october = file('2026-10-01', '2026-10-31', 1000, 850);
  const november = file('2026-10-31', '2026-11-30', 850, 800);
  const all = stored(['2026-10-05', -100], ['2026-10-31', -50], ['2026-10-31', -20], ['2026-11-10', -30]);

  it('connects when the balance is the closing balance of a file that ends on that day, read in either order', () => {
    expect(connectionWarning(november, [october], all)).toBeNull();
    expect(connectionWarning(october, [november], all)).toBeNull();
    // Also over several files that go on from each other.
    const december = file('2026-11-30', '2026-12-31', 800, 790);
    const more = stored(['2026-10-05', -100], ['2026-10-31', -50], ['2026-10-31', -20], ['2026-11-10', -25], ['2026-11-30', -5], ['2026-12-03', -10]);
    expect(connectionWarning(december, [october, november], more)).toBeNull();
    expect(connectionWarning(october, [december, november], more)).toBeNull();
  });

  it('warns when nothing ends there with that balance', () => {
    expect(connectionWarning(file('2026-10-31', '2026-11-30', 840, 790), [october], all)).toMatchObject({ code: 'continuity_mismatch', differenceCents: -60 });
    // The balance is right and the day is not.
    expect(connectionWarning(file('2026-11-04', '2026-11-30', 850, 800), [october], stored(['2026-10-05', -100], ['2026-10-31', -50], ['2026-11-02', -40]))).toMatchObject({ code: 'continuity_mismatch', differenceCents: 40 });
  });

  it('names the gap before a file that the new one goes on from', () => {
    const september = file('2026-09-01', '2026-09-10', 2000, 1900);
    const w = connectionWarning(november, [september, october], stored(['2026-09-05', -100], ['2026-10-05', -100], ['2026-10-31', -50]));
    expect(w).toMatchObject({ code: 'continuity_mismatch', differenceCents: -900 });
    expect(w!.message).toContain('tussen 2026-09-01 en 2026-10-01');
  });

  it('starts at the file of the first day that does not go on from another one', () => {
    const [morning, evening] = [file('2026-11-02', '2026-11-02', 1000, 950), file('2026-11-02', '2026-11-02', 950, 900)];
    const later = file('2026-11-03', '2026-11-30', 900, 900);
    const day = stored(['2026-11-02', -50], ['2026-11-02', -50]);
    for (const others of [[morning, evening], [evening, morning]]) {
      expect(connectionWarning(later, others, day)).toBeNull();
      expect(connectionWarning(later, others, stored(['2026-11-02', -50]))).toMatchObject({ code: 'continuity_mismatch', differenceCents: -50 });
    }
    // Two files that go on from each other are no proof for a later one, and do not show how much is missing (B281).
    const back = [file('2026-11-02', '2026-11-02', 1000, 950), file('2026-11-02', '2026-11-02', 950, 1000)];
    expect(connectionWarning(file('2026-11-05', '2026-11-30', 700, 700), back, stored(['2026-11-02', 0]))).toMatchObject({ code: 'day_start_unclear' });
  });

  it('two files of the first day that start from another balance and do not connect are no start for a later one', () => {
    // The morning ends at 4030.93 and the other file opens at 4134.41 on the same day: what lies between is not there.
    const morning = file('2026-11-02', '2026-11-02', 400_000, 403_093);
    const rest = file('2026-11-02', '2026-11-03', 413_441, 413_000);
    const later = file('2026-11-03', '2026-11-30', 413_000, 412_000);
    const day = stored(['2026-11-02', 3093], ['2026-11-02', -441]);
    for (const others of [[morning, rest], [rest, morning]]) expect(connectionWarning(later, others, day)).toMatchObject({ code: 'continuity_mismatch' });
  });

  it('two files that start on the first day with the same balance are one start', () => {
    const short = file('2026-10-01', '2026-10-15', 1000, 900);
    for (const others of [[short, october], [october, short]]) expect(connectionWarning(november, others, all)).toBeNull();
  });

  it('says nothing without a balance, or about files of the same first day', () => {
    expect(connectionWarning(file('2026-11-01', '2026-11-30', null, null), [october], all)).toBeNull();
    expect(connectionWarning(november, [file('2026-10-01', '2026-10-31', null, null)], all)).toBeNull();
    expect(connectionWarning(october, [file('2026-10-01', '2026-10-15', 7, 7)], all)).toBeNull();
    expect(connectionWarning(october, [], all)).toBeNull();
  });

  it('only a day of which the other file has a transaction is a part in this one', () => {
    const quiet = { ...november, days: ['2026-11-10'] };
    const busy = { ...october, days: ['2026-10-31'] };
    // An opening balance with the date of the previous closing balance: the day is in the file of October.
    expect(partialDays(quiet, [busy])).toEqual(['2026-10-31']);
    expect(sharedDays(quiet, [busy])).toEqual([]);
    expect(partialDays(busy, [quiet])).toEqual([]);
    expect(partialDays(busy, [{ ...quiet, days: ['2026-10-31'] }])).toEqual(['2026-10-31']);
  });

  it('a day that is in part in another file is left out of the stored check, and the other days are not', () => {
    const s = parseCamt053(camtOf([{ account: 'NL13TEST0123456789', from: '2026-10-31', to: '2026-11-30', openingCents: 850, txs: [{ date: '2026-10-31', amountCents: -20 }, { date: '2026-11-10', amountCents: -30 }] }]));
    expect(storedCheckWindow(s)).toEqual({ from: '2026-10-31', to: '2026-11-30', expectedNetCents: -50 });
    expect(storedCheckWindow(s, ['2026-10-31'])).toEqual({ from: '2026-11-01', to: '2026-11-30', expectedNetCents: -30 });
    expect(storedCheckWindow(s, ['2026-11-30'])).toEqual({ from: '2026-10-31', to: '2026-11-29', expectedNetCents: -50 });
    expect(storedCheckWindow({ ...s, periodEnd: '2026-10-31' }, ['2026-10-31'])).toBeNull();
  });
});

describe('CAMT counterparty fallback', () => {
  it('a receipt whose debtor is our own account (a returned direct debit) takes the creditor as counterparty', () => {
    // Turn the first entry (a direct debit to a supplier) into a return: credited, with our own IBAN as debtor.
    const returned = camtXml.replace(
      /(<NtryRef>NTRY00000001<\/NtryRef><Amt Ccy="EUR">22\.56<\/Amt><CdtDbtInd>)DBIT(<\/CdtDbtInd>[\s\S]*?<\/RltdPties>)/,
      (_m, a: string, b: string) => `${a}CRDT${b.replace('</RltdPties>', '<DbtrAcct><Id><IBAN>NL61TEST0001234567</IBAN></Id></DbtrAcct><Dbtr><Nm>Wij zelf</Nm></Dbtr></RltdPties>')}`,
    ).replace(/<TxsSummry>[\s\S]*?<\/TxsSummry>/, '');
    const t = parseCamt053(returned).transactions[0]!;
    expect(t.amountCents).toBe(2256);
    expect([t.counterpartyName, t.counterpartyIban]).toEqual([camtExpected.transactions[0]!.counterpartyName, camtExpected.transactions[0]!.counterpartyIban]);
  });

  it('a payment without creditor account takes the debtor side when that is someone else', () => {
    const noCreditor = camtXml
      .replace(/(<NtryRef>NTRY00000001<\/NtryRef>[\s\S]*?)<RltdPties>[\s\S]*?<\/RltdPties>/, '$1<RltdPties><Dbtr><Nm>Andere partij</Nm></Dbtr><DbtrAcct><Id><IBAN>NL20XBNK0000009999</IBAN></Id></DbtrAcct></RltdPties>')
      .replace(/<TxsSummry>[\s\S]*?<\/TxsSummry>/, '');
    const t = parseCamt053(noCreditor).transactions[0]!;
    expect([t.counterpartyName, t.counterpartyIban]).toEqual(['Andere partij', 'NL20XBNK0000009999']);
  });
});

describe('dedupe sequence', () => {
  it('numbers equal keys within a file from 0, in order', () => {
    expect(assignDedupeSequence(['a', 'b', 'a', 'a', 'c', 'b'])).toEqual([0, 0, 1, 2, 0, 1]);
  });

  it('the key material contains account, date, signed amount and counter account', () => {
    expect(dedupeKeyMaterial('nl61 test 0001 2345 67', { bookingDate: '2025-01-02', amountCents: -2256, counterpartyIban: 'nl90xbnk0000001001' })).toBe(
      'NL61TEST0001234567|2025-01-02|-2256|NL90XBNK0000001001',
    );
    expect(dedupeKeyMaterial('NL61TEST0001234567', { bookingDate: '2025-01-02', amountCents: 5, counterpartyIban: null })).toBe('NL61TEST0001234567|2025-01-02|5|');
    // Not every format gives a counter account that is not an IBAN.
    expect(dedupeKeyMaterial('NL61TEST0001234567', { bookingDate: '2025-01-02', amountCents: 5, counterpartyIban: '123456789' })).toBe('NL61TEST0001234567|2025-01-02|5|');
  });
});
