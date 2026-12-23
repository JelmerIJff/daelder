import { Inventor, inventDates, inventInt } from './invent';

/**
 * Replaces the amounts and dates of an anonymised auditfile by invented ones, and calculates the
 * reports that belong to it (used by scripts/anonymize-xaf.ts).
 *
 * What stays true: every transaction and the opening balance are balanced, VAT is 21% of the base with
 * the same cent differences per document as the original, a payment has the amount of its invoice, and
 * the same documents are open at the end of the year. `reportsOf` reads the file with its own simple
 * extraction, never with the parser in src/core, so it stays an independent check of the import.
 */

interface Line {
  account: string;
  cents: number;
  relation: string | null;
  vat: { code: string; cents: number }[];
}
interface Transaction {
  nr: string;
  journal: string;
  date: string;
  lines: Line[];
}
export interface Book {
  opening: { account: string; cents: number }[];
  transactions: Transaction[];
}

const DEBTORS = '13011';
const CREDITORS = '16011';
const VAT_PAYABLE = '16221.03';
const VAT_RECEIVABLE = '16221.04';
const VAT_SETTLEMENT = '16221.01';
const EARLIER_YEARS = '9999';
const EQUITY = '5501';
const FIXED_ASSETS = '2201.01';

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

function toCents(text: string): number {
  const m = /^(\d+)\.(\d\d)$/.exec(text);
  if (!m) throw new Error('unexpected amount format in the auditfile');
  return Number(m[1]) * 100 + Number(m[2]);
}
const toText = (cents: number) => `${Math.trunc(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
/** 21% of a positive or negative base, half away from zero. */
const vat21 = (cents: number) => Math.sign(cents) * Math.trunc((Math.abs(cents) * 21 + 50) / 100);

const tag = (block: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(block)?.[1] ?? null;
const signed = (block: string, amount: string, type: string) => (tag(block, type) === 'C' ? -1 : 1) * toCents(tag(block, amount)!);
const blocks = (xml: string, name: string) => xml.match(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'g')) ?? [];

export function readBook(xml: string): Book {
  const opening = blocks(xml, 'obLine').map((l) => ({ account: tag(l, 'accID')!, cents: signed(l, 'amnt', 'amntTp') }));
  const transactions = blocks(xml, 'journal').flatMap((j) =>
    blocks(j, 'transaction').map((t) => ({
      nr: tag(t, 'nr')!,
      journal: tag(j, 'jrnID')!,
      date: tag(t, 'trDt')!,
      lines: blocks(t, 'trLine').map((l) => ({
        account: tag(l, 'accID')!,
        cents: signed(l, 'amnt', 'amntTp'),
        relation: tag(l, 'custSupID'),
        vat: blocks(l, 'vat').map((v) => ({ code: tag(v, 'vatID')!, cents: signed(v, 'vatAmnt', 'vatAmntTp') })),
      })),
    })),
  );
  return { opening, transactions };
}

const isInvoice = (t: Transaction) => t.journal === 'Purchases' || t.journal === 'Sales';
const isControl = (l: Line) => l.account === DEBTORS || l.account === CREDITORS;
const isVat = (l: Line) => l.account === VAT_PAYABLE || l.account === VAT_RECEIVABLE;
const documentKey = (l: Line) => `${l.account}|${l.relation}|${Math.abs(l.cents)}`;

/** The same bookkeeping with invented amounts and dates. `openDocuments`: transaction numbers of the invoices open at year end. */
export function inventBook(book: Book, openDocuments: ReadonlySet<string>): Book {
  const inv = new Inventor('xaf');
  const dates = inventDates('xaf', book.transactions.map((t) => t.date));
  const totals = new Map<string, number>();

  /** Gives every line its new amount; the line at `balancing` closes the transaction. */
  const close = (t: Transaction, cents: (number | null)[]): Transaction => {
    const open = cents.flatMap((c, i) => (c === null ? [i] : []));
    if (open.length !== 1) throw new Error(`transaction needs exactly one balancing line, found ${open.length}`);
    const rest = -sum(cents.map((c) => c ?? 0));
    const lines = t.lines.map((l, i) => ({ ...l, cents: cents[i] ?? rest }));
    if (lines.some((l, i) => Math.sign(l.cents) !== Math.sign(t.lines[i]!.cents))) throw new Error('an invented amount changed debit into credit');
    return { ...t, date: dates.get(t.date)!, lines };
  };

  // Invoices first: their totals are the amounts of the payments.
  const invented = new Map<string, Transaction>();
  for (const t of book.transactions.filter(isInvoice)) {
    const control = t.lines.find(isControl)!;
    const range = t.journal === 'Sales' ? [40000, 150000] : t.lines.some((l) => l.account === FIXED_ASSETS) ? [80000, 180000] : [500, 9000];
    const lines = t.lines.map((l) => {
      if (l.vat.length === 0) return l;
      const cents = Math.sign(l.cents) * inv.amount(`base|${control.relation}`, String(Math.abs(l.cents)), range[0]!, range[1]!);
      return { ...l, cents, vat: l.vat.map((v) => ({ ...v, cents: Math.sign(v.cents) * Math.abs(vat21(cents)) })) };
    });
    const originalVat = Math.abs(sum(t.lines.flatMap((l) => l.vat.map((v) => v.cents))));
    const newVat = Math.abs(sum(lines.flatMap((l) => l.vat.map((v) => v.cents))));
    const amounts = lines.map((l) => {
      if (isControl(l)) return null;
      if (!isVat(l)) return l.cents;
      // The document can differ a cent from the calculated VAT (B34): keep that difference.
      const difference = Math.abs(l.cents) - originalVat;
      if (Math.abs(difference) > 1) throw new Error('unexpected VAT difference in a document');
      return Math.sign(l.cents) * (newVat + difference);
    });
    const result = close({ ...t, lines }, amounts);
    invented.set(t.nr, result);
    const total = Math.abs(result.lines.find(isControl)!.cents);
    const known = totals.get(documentKey(control));
    if (known !== undefined && known !== total) throw new Error('two documents with the same original total got different totals');
    totals.set(documentKey(control), total);
  }

  for (const t of book.transactions.filter((x) => !isInvoice(x))) {
    if (t.lines.some((l) => l.vat.length > 0)) throw new Error('unexpected VAT outside an invoice');
    const settlement = t.lines.findIndex((l) => l.account === VAT_SETTLEMENT);
    // The balancing line: the VAT settlement, the bank, or else the last line.
    const bank = t.lines.findIndex((l) => l.account.startsWith('10201.'));
    const balancing = settlement >= 0 ? settlement : bank >= 0 ? bank : t.lines.length - 1;
    const amounts = t.lines.map((l, i) => {
      if (i === balancing) return null;
      const original = String(Math.abs(l.cents));
      if (settlement >= 0) {
        const range = l.account === VAT_PAYABLE ? [2000, 5000] : l.account === VAT_RECEIVABLE ? [9000, 14000] : [5, 95];
        return Math.sign(l.cents) * inv.amount(`settlement|${l.account}`, original, range[0]!, range[1]!);
      }
      const known = isControl(l) ? totals.get(documentKey(l)) : undefined;
      return Math.sign(l.cents) * (known ?? inv.amount(`other|${l.account}|${l.relation}`, original, isControl(l) && l.account === DEBTORS ? 40000 : 300, l.account === DEBTORS ? 150000 : 20000));
    });
    invented.set(t.nr, close(t, amounts));
  }
  const transactions = book.transactions.map((t) => invented.get(t.nr)!);

  // Opening balance: debtors end at 0, creditors at the open documents plus an open part of the opening balance.
  const movement = (account: string) => sum(transactions.flatMap((t) => t.lines.filter((l) => l.account === account).map((l) => l.cents)));
  const openDocs = sum(transactions.filter((t) => openDocuments.has(t.nr)).map((t) => t.lines.find((l) => l.account === CREDITORS)!.cents));
  const leftOver = inventInt('xaf|left over from the opening balance', 4000, 9000);
  const opening = book.opening.map((o) => {
    if (o.cents === 0 || o.account === EQUITY) return { ...o, cents: 0 };
    if (o.account === DEBTORS) return { ...o, cents: -movement(DEBTORS) };
    if (o.account === CREDITORS) return { ...o, cents: openDocs - leftOver - movement(CREDITORS) };
    return { ...o, cents: Math.sign(o.cents) * inv.amount(`opening|${o.account}`, String(Math.abs(o.cents)), 2000, o.account.startsWith('10201.') ? 250000 : 60000) };
  });
  const equity = opening.find((o) => o.account === EQUITY);
  if (!equity) throw new Error('no equity account in the opening balance');
  equity.cents = -sum(opening.map((o) => o.cents));

  // Nothing real is left: amounts of a euro or more never equal the original on the same line.
  book.transactions.forEach((t, i) => {
    t.lines.forEach((l, j) => {
      if (Math.abs(l.cents) >= 100 && l.cents === transactions[i]!.lines[j]!.cents) throw new Error('an original amount is still in the output');
    });
  });
  return { opening, transactions };
}

/** Writes the amounts and dates of `book` into the auditfile it was read from (or the same one in the other version). */
export function writeBook(xml: string, book: Book): string {
  const set = (block: string, name: string, value: string) => block.replace(new RegExp(`<${name}>[^<]*</${name}>`, 'g'), `<${name}>${value}</${name}>`);
  const setAmount = (block: string, name: string, type: string, cents: number, zeroType: string) => set(set(block, name, toText(cents)), type, cents < 0 ? 'C' : cents > 0 ? 'D' : zeroType);
  const totalsOf = (cents: number[]) => ({ debit: toText(sum(cents.filter((c) => c > 0))), credit: toText(sum(cents.filter((c) => c < 0))) });
  /** The totals stand in the header of a section, before its first line. */
  const setTotals = (section: string, cents: number[]) => {
    const t = totalsOf(cents);
    return section.replace(/<totalDebit>[^<]*</, `<totalDebit>${t.debit}<`).replace(/<totalCredit>[^<]*</, `<totalCredit>${t.credit}<`);
  };

  const byNr = new Map(book.transactions.map((t) => [t.nr, t]));
  let openingLine = 0;
  return xml
    .replace(/<openingBalance>[\s\S]*?<\/openingBalance>/, (section) =>
      setTotals(section, book.opening.map((o) => o.cents)).replace(/<obLine>[\s\S]*?<\/obLine>/g, (l) => {
        const o = book.opening[openingLine++]!;
        if (tag(l, 'accID') !== o.account) throw new Error('the opening balance has another order in this version');
        return setAmount(l, 'amnt', 'amntTp', o.cents, tag(l, 'amntTp')!);
      }),
    )
    .replace(/<transactions>[\s\S]*?<\/transactions>/, (section) =>
      setTotals(section, book.transactions.flatMap((t) => t.lines.map((l) => l.cents))).replace(/<transaction>[\s\S]*?<\/transaction>/g, (block) => {
        const t = byNr.get(tag(block, 'nr')!);
        if (!t) throw new Error('a transaction is missing in one of the versions');
        let i = 0;
        const out = block.replace(/<trLine>[\s\S]*?<\/trLine>/g, (l) => {
          const line = t.lines[i++]!;
          if (tag(l, 'accID') !== line.account) throw new Error('a transaction has another order in this version');
          let v = 0;
          const withVat = l.replace(/<vat>[\s\S]*?<\/vat>/g, (x) => setAmount(x, 'vatAmnt', 'vatAmntTp', line.vat[v++]!.cents, 'D'));
          return setAmount(withVat, 'amnt', 'amntTp', line.cents, 'D');
        });
        return set(set(out, 'trDt', t.date), 'effDate', t.date);
      }),
    );
}

export interface AccountInfo {
  /** Accounts of the trial balance, in report order (without 9999, which that report leaves out). */
  trialBalance: readonly string[];
  /** Accounts of the profit and loss, with their kind. */
  results: readonly { code: string; soort: string }[];
  /** VAT codes: section, name and rubrics as the VAT overview shows them, with the code in the auditfile. */
  vat: readonly { sectie: string; naam: string; rubrieken: string[]; code: string }[];
}

/** The reports that belong to the auditfile, calculated from its lines only. */
export function reportsOf(book: Book, info: AccountInfo, openDocuments: ReadonlySet<string>, months = 12) {
  const lines = book.transactions.flatMap((t) => t.lines.map((l) => ({ ...l, month: Number(t.date.slice(5, 7)) })));
  const openingOf = (code: string) => sum(book.opening.filter((o) => o.account === code).map((o) => o.cents));
  const trial = (code: string) => {
    const own = lines.filter((l) => l.account === code).map((l) => l.cents);
    const row = { code, beginbalansCents: openingOf(code), debetCents: sum(own.filter((c) => c > 0)), creditCents: 0 - sum(own.filter((c) => c < 0)), saldoCents: 0 };
    row.saldoCents = row.beginbalansCents + row.debetCents - row.creditCents;
    return row;
  };
  const rekeningen = [...info.trialBalance.map(trial), trial(EARLIER_YEARS)];
  const resultCodes = new Set(info.results.map((r) => r.code));
  const perMonth = (codes: ReadonlySet<string>) => Array.from({ length: months }, (_, m) => 0 - sum(lines.filter((l) => codes.has(l.account) && l.month === m + 1).map((l) => l.cents)));
  const results = info.results.map((r) => {
    const sign = r.soort === 'omzet' ? 1 : -1;
    const perMaandGetoondCents = perMonth(new Set([r.code])).map((c) => (c === 0 ? 0 : sign * c));
    const jaarGetoondCents = sum(perMaandGetoondCents);
    return { code: r.code, soort: r.soort, perMaandGetoondCents, jaarGetoondCents, jaarSaldoCents: jaarGetoondCents === 0 ? 0 : -sign * jaarGetoondCents };
  });
  const totalOf = (soort: string) => sum(results.filter((r) => r.soort === soort).map((r) => r.jaarGetoondCents));
  const nettoresultaatCents = totalOf('omzet') - totalOf('kosten');
  const btwOverzicht = info.vat.map(({ code, ...v }) => {
    const base = sum(lines.filter((l) => l.vat.some((x) => x.code === code)).map((l) => l.cents));
    // The overview shows no VAT for reverse charge: the document has none.
    const own = book.transactions.filter((t) => t.lines.some((l) => l.vat.some((x) => x.code === code)));
    const vat = v.rubrieken.length > 1 ? 0 : sum(own.flatMap((t) => t.lines.filter(isVat).map((l) => l.cents)));
    return { ...v, grondslagCents: Math.abs(base), btwCents: Math.abs(vat) };
  });
  const documentenInBoekjaar = book.transactions
    .filter((t) => openDocuments.has(t.nr))
    .map((t) => ({ datum: t.date, openCents: -t.lines.find((l) => l.account === CREDITORS)!.cents }))
    .sort((a, b) => (a.datum === b.datum ? a.openCents - b.openCents : a.datum < b.datum ? -1 : 1));
  const totaalCents = 0 - trial(CREDITORS).saldoCents;
  return {
    kolommenbalans: {
      rekeningen,
      totaalDebetCents: sum(lines.filter((l) => l.cents > 0).map((l) => l.cents)),
      totaalCreditCents: 0 - sum(lines.filter((l) => l.cents < 0).map((l) => l.cents)),
    },
    balans: rekeningen.filter((r) => r.code !== EARLIER_YEARS && !resultCodes.has(r.code) && r.saldoCents !== 0).map((r) => ({ code: r.code, saldoCents: r.saldoCents })),
    eerdereJarenCents: 0 - openingOf(EARLIER_YEARS),
    winstEnVerlies: {
      rekeningen: results,
      totaalOmzetCents: totalOf('omzet'),
      totaalKostenCents: totalOf('kosten'),
      nettoresultaatCents,
      nettoresultaatPerMaandCents: perMonth(resultCodes),
    },
    btwOverzicht,
    openstaandeCrediteuren: { documentenInBoekjaar, vanVoorBoekjaarCents: totaalCents - sum(documentenInBoekjaar.map((d) => d.openCents)), totaalCents },
  };
}
