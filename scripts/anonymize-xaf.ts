import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inventBook, readBook, reportsOf, writeBook } from './invent-xaf';
import { readXlsx, type Sheet } from './xlsx';

/**
 * Makes the anonymised auditfiles in tests/fixtures/xaf from the Moneybird export in fixtures/moneybird
 * (PLAN.md fase 6), plus tests/fixtures/xaf/verwacht.json with the expected outcome.
 *
 * Names, addresses, e-mail, phone, KVK and VAT numbers, IBANs, descriptions, document numbers,
 * Moneybird ids, amounts and dates are all replaced by invented values (B69); account codes, RGS codes,
 * journals and the structure stay. The same original value gets the same invented value in both
 * versions (3.2 and 4.0).
 *
 * The expected outcome comes from `reportsOf` in invent-xaf.ts, a simple addition that does not use the
 * parser in src/core. Before anything is replaced, the script checks that this addition gives exactly
 * the figures of the Moneybird reports (kolommenbalans, balans, resultatenrekening, btw-overzicht,
 * ouderdomsanalyse) for the real file; only then is it used for the invented one. The script refuses to write when a text element it does not
 * know is present, or when an original value is still in the output.
 *
 * Usage: pnpm anonymize:xaf   Prints counts only, never values from fixtures/ (project rules).
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const MB = path.join(ROOT, 'fixtures/moneybird');

/**
 * The export files are found by pattern, never by name: Moneybird puts the administration name in
 * every file name, and that name must not end up in the repository (project rules).
 */
function findOne(dir: string, re: RegExp, what: string): string {
  const hits = readdirSync(dir).filter((f) => re.test(f));
  if (hits.length !== 1) throw new Error(`expected exactly one ${what} in fixtures/moneybird, found ${hits.length}`);
  return path.join(dir, hits[0]!);
}

function sources() {
  const exportDir = findOne(MB, /^[^.]+_\d{4}$/, 'export folder');
  const xaf40 = findOne(MB, /_auditfile_4_0_.*\.xaf$/, 'XAF 4.0 auditfile');
  return {
    /** The administration name as Moneybird writes it in the file names. */
    administrationName: path.basename(xaf40).replace(/_auditfile_4_0_.*$/, ''),
    xaf40,
    xaf32: findOne(path.join(exportDir, 'auditfile'), /_auditfile_3_2_.*\.xaf$/, 'XAF 3.2 auditfile'),
    kolommenbalans: findOne(path.join(exportDir, 'general_ledger'), /kolommenbalans.*\.xlsx$/, 'kolommenbalans'),
    balans: findOne(path.join(exportDir, 'balance_sheet'), /balans.*\.xlsx$/, 'balans'),
    resultatenrekening: findOne(path.join(exportDir, 'profit_loss'), /resultatenrekening.*per_maand.*\.xlsx$/, 'resultatenrekening per maand'),
    btw: findOne(path.join(exportDir, 'tax'), /btw_overzicht.*\.xlsx$/, 'btw-overzicht'),
    crediteurenOuderdom: findOne(path.join(exportDir, 'report_creditor_aging'), /\.xlsx$/, 'ouderdomsanalyse crediteuren'),
    brugstaat: findOne(MB, /_brugstaat_.*\.xml$/, 'brugstaat'),
  };
}
const OUT = path.join(ROOT, 'tests/fixtures/xaf');

// ===== Helpers (amounts as text, never floats) =====

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const pad = (n: number, w: number) => String(n).padStart(w, '0');

/** A decimal as written by Excel ("-12.345000000000001", "1249.95", "4.5E-2") to cents, rounded half away from zero. */
function cents(text: string): number {
  const t = text.trim();
  if (t === '') return 0;
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(t);
  if (!m) throw new Error('unexpected number format in a report');
  let digits = m[2]! + (m[3] ?? '');
  let point = m[2]!.length + Number(m[4] ?? 0);
  if (point < 0) {
    digits = '0'.repeat(-point) + digits;
    point = 0;
  }
  digits = digits.padEnd(point + 3, '0');
  const whole = BigInt(digits.slice(0, point + 2) || '0');
  const rounded = Number(digits[point + 2]) >= 5 ? whole + 1n : whole;
  const v = Number(m[1] ? -rounded : rounded);
  return v === 0 ? 0 : v;
}

/** A valid Dutch IBAN (mod-97) for an invented account number. */
function makeIban(n: number): string {
  const bban = `TEST${pad(n, 10)}`;
  const numeric = `${bban}NL00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  return `NL${pad(Number(98n - (BigInt(numeric) % 97n)), 2)}${bban}`;
}

// ===== Anonymising an auditfile =====

/** Text elements this pass keeps: structure and codes. Dates and amounts are replaced afterwards by inventBook. */
const KEEP = new Set([
  'fiscalYear', 'startDate', 'endDate', 'curCode', 'dateCreated', 'softwareDesc', 'softwareVersion', 'RGSVersion',
  'taxRegistrationCountry', 'country', 'accID', 'accTp', 'RGScode', 'leadReference', 'leadCrossRef',
  'vatToPayAccID', 'vatToClaimAccID', 'periodNumber', 'periodDesc', 'startDatePeriod', 'startTimePeriod', 'endDatePeriod', 'endTimePeriod',
  'opBalDate', 'linesCount', 'totalDebit', 'totalCredit', 'nr', 'amnt', 'amntTp', 'jrnID', 'jrnTp', 'trDt', 'effDate',
  'vatPerc', 'vatAmnt', 'vatAmntTp',
]);

/** Account descriptions that are generic (Moneybird defaults and asset names), after the owner's name became "Eigenaar". */
const GENERIC_ACCOUNT_NAMES = new Set([
  'Administratiekosten', 'Afrondingsverschillen', 'Afschrijving sinds aanschaf Camera', 'Afschrijving sinds aanschaf Telefoon',
  'Afschrijvingskosten Camera', 'Afschrijvingskosten Telefoon', 'Afschrijvingskosten', 'Algemene kosten', 'Bankkosten',
  'Betaalde en/of ontvangen btw', 'Btw', 'Camera', 'Crediteuren', 'Debiteuren', 'Eigenaar', 'Financiële rekeningen',
  'Huisvestingskosten', 'Hulprekeningen', 'Inkomstenbelasting en ZVW Eigenaar', 'Koersverschillen', 'Kruisposten',
  'Nog te betalen kosten', 'Nog te factureren omzet', 'Omzet', 'Ongecategoriseerde inkomsten', 'Ongecategoriseerde uitgaven',
  'Onttrekkingen Eigenaar', 'Overboekingen tussen eigen rekeningen', 'Overige schulden', 'Overige vorderingen',
  'Privé Eigenaar (kapitaal)', 'Resultaat openstaande boekjaren', 'Software', 'Stortingen Eigenaar', 'Te betalen btw',
  'Te rubriceren betalingen', 'Te rubriceren ontvangen betalingen', 'Te rubriceren transacties', 'Te vorderen btw',
  'Telefoon en internet', 'Telefoon', 'Tussenrekening onverwerkte banktransacties', 'Verkoopkosten', 'Verrekeningen',
  'Vervoerskosten', 'Vooruitgefactureerde kosten', 'Vooruitgefactureerde omzet',
]);
/** A bank account: a bank's name and the (invented) IBAN. */
const BANK_ACCOUNT_NAME = /^(ING|KNAB|Revolut|Rabobank|ABN AMRO|bunq|Triodos|ASN Bank|SNS|RegioBank) NL\d{2}TEST\d{10}$/;
/** VAT code descriptions: rate and rubrics only. */
const GENERIC_VAT_DESC = /^(\d{1,2}% btw|(Binnen|Buiten) EU \d{1,2}% \(btw verlegd\)|Btw verlegd \d{1,2}%|Vrijgesteld|Geen btw) \[NL\/[0-9a-e]{2}(, NL\/[0-9a-e]{2})*\]$/;
/** Journal ids and descriptions: Moneybird's fixed journals. */
const GENERIC_JOURNAL = new Set(['Bank', 'Memo', 'Purchases', 'Sales', 'Payment', 'Manual payments registered at sales invoices and purchase invoices']);

/** Shared state, so that both versions get the same invented values. */
class Anonymiser {
  readonly originals = new Set<string>();
  private readonly maps = new Map<string, Map<string, string>>();
  ownerName: string | null = null;
  private ibanCount = 0;
  /** Invented banks: the first account in the file gets the first one, and so on. */
  private readonly bankOf = new Map<string, string>();
  private readonly banks = ['ING', 'Rabobank', 'bunq', 'Triodos', 'ASN Bank'];
  constructor(readonly debtors: Set<string>, readonly creditors: Set<string>) {}

  /** The invented value for `original` in namespace `ns`; `make` gets a 1-based sequence number. */
  pick(ns: string, original: string, make: (n: number) => string): string {
    this.originals.add(original);
    let m = this.maps.get(ns);
    if (!m) this.maps.set(ns, (m = new Map()));
    let v = m.get(original);
    if (v === undefined) {
      v = make(m.size + 1);
      m.set(original, v);
    }
    return v;
  }

  count(ns: string) {
    return this.maps.get(ns)?.size ?? 0;
  }

  /**
   * Account descriptions are generic Moneybird names, except the owner's name and IBANs in them. Fail
   * closed: a description that is not a known generic name (after replacing those) stops the script,
   * because a custom account name can hold personal data (a loan to a person, a client's name).
   */
  accountName(original: string): string {
    let s = original;
    if (this.ownerName) s = s.split(this.ownerName).join('Eigenaar');
    s = s.replace(/\b[A-Z]{2}\d{2}[A-Z]{4}\d{6,}\b/g, (iban) => this.pick('iban', iban, () => makeIban(++this.ibanCount)));
    if (BANK_ACCOUNT_NAME.test(s)) {
      const iban = s.slice(s.lastIndexOf(' ') + 1);
      if (!this.bankOf.has(iban)) this.bankOf.set(iban, this.banks[this.bankOf.size] ?? 'ING');
      return `${this.bankOf.get(iban)} ${iban}`;
    }
    if (!GENERIC_ACCOUNT_NAMES.has(s)) {
      throw new Error(`unknown account description (${s.replace(/\p{L}/gu, 'a').replace(/\d/g, '9')}); add it to GENERIC_ACCOUNT_NAMES only if it holds no personal data`);
    }
    return s;
  }
}

/**
 * Rewrites every leaf text of the auditfile through `replace(path, text)`, keeping all markup. The
 * path is the list of element names from the root; `ctx` carries the account of the current line.
 */
function rewrite(xml: string, a: Anonymiser): string {
  const stack: string[] = [];
  let line: { accID?: string } = {};
  let lineNo = 0;
  const company = (name: string) => {
    const fixed: Record<string, string> = { companyName: 'Voorbeeld Eenmanszaak', Commercenr: '12345678', companyIdent: '12345678', taxRegIdent: 'NL000099998B57', streetname: 'Voorbeeldstraat', number: '1', city: 'Utrecht', postalCode: '3511 AA' };
    return fixed[name];
  };
  return xml.replace(/<(\/?)([A-Za-z_][\w.-]*)((?:\s[^>]*?)?)(\/?)>([^<]*)/g, (whole, close: string, name: string, attrs: string, selfClose: string, after: string) => {
    if (close) {
      stack.pop();
      if (name === 'trLine') line = {};
      return whole;
    }
    if (selfClose) return whole;
    stack.push(name);
    const text = unesc(after);
    if (text.trim() === '') return whole;
    const parent = stack.at(-2) ?? '';
    const tag = `<${name}${attrs}>`;
    let out: string;
    if (KEEP.has(name)) {
      out = text;
      if (name === 'accID' && parent === 'trLine') line.accID = text;
    } else if (parent === 'company' || (parent === 'streetAddress' && stack.at(-3) === 'company')) {
      const v = company(name);
      if (v === undefined) throw new Error(`unexpected element <${name}> in company; add it to the script`);
      a.originals.add(text);
      out = v;
    } else if (stack.includes('customerSupplier')) {
      if (name === 'custSupID') currentCustSup = text;
      const cs = a.pick('custSup', currentCustSup, (n) => pad(n, 2));
      const fixed: Record<string, string> = {
        custSupID: String(Number(cs)),
        custSupName: `Relatie ${cs}`,
        contact: `Contactpersoon ${cs}`,
        telephone: `06-000000${cs}`,
        eMail: `relatie${cs}@example.test`,
        commerceNr: `900000${cs}`,
        streetname: `Straat ${cs}`,
        number: cs,
        city: 'Plaats',
        postalCode: `10${cs} AA`,
        custSupTp: text,
      };
      if (name === 'taxRegIdent') {
        a.originals.add(text);
        out = text.startsWith('NL') ? `NL0000000${cs}B01` : `${text.slice(0, 2)}000000000${cs}`;
      } else if (fixed[name] !== undefined) {
        if (name !== 'custSupTp') a.originals.add(text);
        out = fixed[name]!;
      } else {
        throw new Error(`unexpected element <${name}> in customerSupplier; add it to the script`);
      }
    } else if (name === 'accDesc') {
      out = a.accountName(text);
    } else if (name === 'leadCode') {
      out = a.pick('lead', text, (n) => `L${pad(n, 3)}`);
    } else if (name === 'vatID') {
      out = a.pick('vat', text, (n) => `BTW${n}`);
    } else if (name === 'vatDesc') {
      // "21% btw [NL/1a]": a generic label; anything else stops the script (fail closed).
      if (!GENERIC_VAT_DESC.test(text)) throw new Error('unknown VAT code description; extend GENERIC_VAT_DESC only if it holds no personal data');
      out = text;
    } else if (name === 'jrnID' || (name === 'desc' && parent === 'journal')) {
      if (!GENERIC_JOURNAL.has(text)) throw new Error('unknown journal; extend GENERIC_JOURNAL only if it holds no personal data');
      out = text;
    } else if (name === 'opBalDesc') {
      a.originals.add(text);
      out = 'Beginbalans';
    } else if (name === 'custSupID') {
      out = String(Number(a.pick('custSup', text, (n) => pad(n, 2))));
    } else if (name === 'docRef') {
      out = a.pick('docRef', text, (n) => `KENMERK-${pad(n, 4)}`);
    } else if (name === 'nr' && parent === 'transaction') {
      out = text;
    } else if (name === 'desc' && parent === 'transaction') {
      a.originals.add(text);
      out = `Testboeking-${pad(++lineNo, 4)}`;
    } else if (name === 'desc' && parent === 'trLine') {
      // The line on debtors or creditors holds the document number; other lines a description.
      if (line.accID && a.debtors.has(line.accID)) out = a.pick('salesNo', text, (n) => `VF-TEST-${pad(n, 3)}`);
      else if (line.accID && a.creditors.has(line.accID)) out = a.pick('purchaseNo', text, (n) => `INK-TEST-${pad(n, 3)}`);
      else {
        a.originals.add(text);
        out = 'Omschrijving';
      }
    } else {
      throw new Error(`unexpected text element <${name}> (in <${parent}>); add it to KEEP or replace it`);
    }
    return `${tag}${esc(out)}`;
  });
}

// The customerSupplier block being rewritten: custSupID comes first in both versions.
let currentCustSup = '';

/** Transaction numbers are 26-digit Moneybird ids: replaced in a second pass, the same in both files. */
function renumberTransactions(xml: string, a: Anonymiser): string {
  return xml.replace(/(<transaction>\s*<nr>)([^<]+)(<\/nr>)/g, (_m, open: string, nr: string, close: string) => `${open}${a.pick('trNr', nr, (n) => `T${pad(n, 4)}`)}${close}`);
}

function findOwner(xml: string): string | null {
  // Moneybird names the capital account "Privé <owner> (kapitaal)".
  return /<accDesc>Priv(?:é|&#233;) (.+?) \(kapitaal\)<\/accDesc>/.exec(xml)?.[1] ?? null;
}

function controlAccounts(xml: string) {
  const accounts = [...xml.matchAll(/<ledgerAccount>([\s\S]*?)<\/ledgerAccount>/g)].map((m) => ({
    id: /<accID>([^<]+)</.exec(m[1]!)![1]!,
    rgs: /<(?:RGScode|leadReference)>([^<]+)</.exec(m[1]!)?.[1] ?? '',
  }));
  return {
    debtors: new Set(accounts.filter((x) => x.rgs.startsWith('BVorDeb')).map((x) => x.id)),
    creditors: new Set(accounts.filter((x) => x.rgs.startsWith('BSchCre')).map((x) => x.id)),
  };
}

// ===== Expected outcome from the Moneybird reports =====

const codeOf = (label: string) => /\[([^\]]+)\]\s*$/.exec(label)?.[1] ?? null;
const depthOf = (label: string) => (/^(-*)/.exec(label)![1]!.length / 2) | 0;

function kolommenbalans(sheet: Sheet) {
  const rows = sheet.rows.filter((r) => r[5] && /^[\d.]+$/.test(r[5]));
  const rekeningen = rows.map((r) => {
    const row = { code: r[5]!, beginbalansCents: cents(r[1]!), debetCents: cents(r[2]!), creditCents: cents(r[3]!), saldoCents: cents(r[4]!) };
    if (row.beginbalansCents + row.debetCents - row.creditCents !== row.saldoCents) throw new Error('kolommenbalans does not add up for a row');
    return row;
  });
  const total = sheet.rows.findLast((r) => r[2] && r[3] && !r[0])!;
  return { rekeningen, totaalDebetCents: cents(total[2]!), totaalCreditCents: cents(total[3]!) };
}

function balans(sheet: Sheet) {
  let side: 'activa' | 'passiva' = 'activa';
  let headers = 0;
  const regels: { code: string | null; label: string | null; diepte: number; kant: string; getoondCents: number; saldoCents: number }[] = [];
  const totalen: Record<string, number> = {};
  let group: string | null = null;
  const perJaar: Record<string, number> = {};
  for (const r of sheet.rows) {
    const label = r[0] ?? '';
    if (!label && r[1] && /^\d\d-\d\d-\d{4}$/.test(r[1])) {
      headers++;
      side = headers === 1 ? 'activa' : 'passiva';
      continue;
    }
    if (!label && r[1]) {
      totalen[side] = cents(r[1]);
      continue;
    }
    if (!label || r[1] === undefined || r[1] === '') {
      group = null;
      continue;
    }
    const code = codeOf(label);
    const depth = depthOf(label);
    const shown = cents(r[1]);
    if (!code && depth === 1) group = 'resultaat';
    if (!code && depth === 2 && group === 'resultaat' && /^-+ \d{4}$/.test(label)) {
      perJaar[label.replace(/^-+ /, '')] = shown;
      continue;
    }
    regels.push({ code, label: code ? null : 'Resultaat openstaande boekjaren', diepte: depth, kant: side, getoondCents: shown, saldoCents: side === 'activa' ? shown : -shown });
  }
  // Leaves: a row whose next row is not deeper.
  const leaves = regels.filter((r, i) => r.code && !(regels[i + 1] && regels[i + 1]!.diepte > r.diepte));
  return { regels, bladeren: leaves.map((l) => ({ code: l.code!, kant: l.kant, saldoCents: l.saldoCents })), resultaatOpenstaandeBoekjaren: { getoondCents: regels.find((r) => r.label)!.getoondCents, perJaar }, totaalActivaCents: totalen.activa!, totaalPassivaCents: totalen.passiva! };
}

function resultatenrekening(sheet: Sheet) {
  const months = sheet.rows[0]!.slice(1).length;
  const rows = sheet.rows.slice(1).filter((r) => r[0]);
  const withCode = rows.map((r) => ({ label: r[0]!, code: codeOf(r[0]!), depth: depthOf(r[0]!), values: r.slice(1, months + 1).map((v) => cents(v ?? '')) }));
  const leaves = withCode.filter((r, i) => r.code && !(withCode[i + 1]?.code && withCode[i + 1]!.depth > r.depth));
  const total = (re: RegExp) => withCode.find((r) => re.test(r.label))!.values;
  const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
  const omzet = total(/^Totaal omzet/);
  const kosten = total(/^Totaal kosten/);
  const netto = total(/^Nettoresultaat/);
  // Revenue rows are shown positive (credit), cost rows positive (debit).
  const isRevenue = (r: { label: string }) => withCode.findIndex((x) => x === r) < withCode.findIndex((x) => /^Kosten/.test(x.label));
  return {
    rekeningen: leaves.map((r) => ({ code: r.code!, soort: isRevenue(r) ? 'omzet' : 'kosten', perMaandGetoondCents: r.values, jaarGetoondCents: sum(r.values), jaarSaldoCents: isRevenue(r) ? -sum(r.values) : sum(r.values) })),
    totaalOmzetCents: sum(omzet),
    totaalKostenCents: sum(kosten),
    nettoresultaatCents: sum(netto),
    nettoresultaatPerMaandCents: netto,
  };
}

function btwOverzicht(sheet: Sheet) {
  let section = '';
  const regels: { sectie: string; naam: string; rubrieken: string[]; grondslagCents: number; btwCents: number }[] = [];
  for (const r of sheet.rows) {
    if (r[0] && !r[1] && !r[3]) section = r[0];
    if (r[0] && r[1] && /NL\//.test(r[1])) {
      regels.push({ sectie: section, naam: r[0], rubrieken: [...r[1].matchAll(/NL\/(\w+)/g)].map((m) => m[1]!), grondslagCents: cents(r[3]!), btwCents: cents(r[4]!) });
    }
  }
  return regels;
}

function brugstaat(xml: string) {
  return [...xml.matchAll(/<Record>([\s\S]*?)<\/Record>/g)].map((m) => {
    const t = (n: string) => new RegExp(`<${n}>([^<]*)</${n}>`).exec(m[1]!)?.[1] ?? null;
    const open = t('OpeningBalance');
    return { code: t('LedgerAccountId')!, beginbalansCents: open === null ? null : cents(open), saldoCents: cents(t('ClosingBalance')!) };
  });
}

/**
 * The creditor aging report at the end of the year: per open document its date and open amount (no
 * names or numbers). Documents dated before the fiscal year came from the opening balance.
 */
function crediteurenOuderdom(sheet: Sheet, yearStart: string) {
  const docs = sheet.rows
    .filter((r) => !r[0] && r[6] && /^\d{4}-\d\d-\d\d$/.test(r[6]) && r[9])
    .map((r) => ({ datum: r[6]!, openCents: cents(r[9]!) }));
  const totaalCents = cents(sheet.rows.at(-1)![4]!);
  const sum = (xs: { openCents: number }[]) => xs.reduce((a, d) => a + d.openCents, 0);
  if (sum(docs) !== totaalCents) throw new Error('creditor aging report does not add up');
  const before = docs.filter((d) => d.datum < yearStart);
  return {
    documentenInBoekjaar: docs.filter((d) => d.datum >= yearStart).sort((a, b) => (a.datum === b.datum ? a.openCents - b.openCents : a.datum < b.datum ? -1 : 1)),
    vanVoorBoekjaarCents: sum(before),
    totaalCents,
  };
}

/** Refuses input the rewriter does not understand: CDATA, comments, processing instructions. */
function assertPlainXml(xml: string) {
  if (xml.includes('<![CDATA[')) throw new Error('the auditfile contains CDATA; the anonymiser does not handle it');
  if (xml.includes('<!--')) throw new Error('the auditfile contains comments; the anonymiser does not handle them');
  if (/<\?(?!xml\s)/.test(xml)) throw new Error('the auditfile contains processing instructions; the anonymiser does not handle them');
  if (xml.includes('<!DOCTYPE') || xml.includes('<!ENTITY')) throw new Error('the auditfile contains a DTD; the anonymiser does not handle it');
}

// ===== Main =====

function main() {
  const SRC = sources();
  const xaf40 = readFileSync(SRC.xaf40, 'utf8');
  const xaf32 = readFileSync(SRC.xaf32, 'utf8');
  assertPlainXml(xaf40);
  assertPlainXml(xaf32);
  const control = controlAccounts(xaf40);
  const a = new Anonymiser(control.debtors, control.creditors);
  a.ownerName = findOwner(xaf40);
  // Fail closed: without the owner's name the account descriptions could still hold it.
  if (!a.ownerName) throw new Error('owner name not found (capital account "Privé <naam> (kapitaal)"); adjust findOwner');
  a.originals.add(a.ownerName);
  for (const part of a.ownerName.split(/\s+/)) if (part.length >= 3) a.originals.add(part);
  a.originals.add(SRC.administrationName);

  // Both files with the same anonymiser: same invented values for the same originals.
  let out40 = renumberTransactions(rewrite(xaf40, a), a);
  currentCustSup = '';
  let out32 = renumberTransactions(rewrite(xaf32, a), a);
  // Every IBAN-like or long number in the output must be invented.
  for (const text of [out40, out32]) {
    for (const m of text.matchAll(/\b[A-Z]{2}\d{2}[A-Z]{4}\d{6,}\b/g)) if (!m[0].includes('TEST')) throw new Error('an IBAN is still in the output');
    for (const m of text.matchAll(/<(\w+)>(\d{9,})</g)) throw new Error(`a long number is still in the output (<${m[1]}>, ${m[2]!.length} digits)`);
  }

  // ----- Expected outcome -----
  const kb = kolommenbalans(readXlsx(SRC.kolommenbalans)[0]!);
  const bal = balans(readXlsx(SRC.balans)[0]!);
  const wv = resultatenrekening(readXlsx(SRC.resultatenrekening)[0]!);
  const btw = btwOverzicht(readXlsx(SRC.btw)[0]!);
  const ouderdom = crediteurenOuderdom(readXlsx(SRC.crediteurenOuderdom)[0]!, '2025-01-01');
  const brug = brugstaat(readFileSync(SRC.brugstaat, 'utf8'));
  // Cross-check: the brugstaat (XML) and the kolommenbalans (xlsx) give the same balances.
  for (const b of brug) {
    const k = kb.rekeningen.find((r) => r.code === b.code);
    if (!k || k.saldoCents !== b.saldoCents || (b.beginbalansCents !== null && b.beginbalansCents !== k.beginbalansCents)) throw new Error('brugstaat and kolommenbalans disagree');
  }
  // The result of earlier years (2023, 2024) is the opening balance of account 9999 in the auditfile;
  // the kolommenbalans does not list it, the balance sheet shows it as "Resultaat openstaande boekjaren".
  const earlier = Object.entries(bal.resultaatOpenstaandeBoekjaren.perJaar).filter(([y]) => Number(y) < 2025).reduce((s, [, v]) => s + v, 0);

  // ----- Our own addition gives the figures of the Moneybird reports for the real file -----
  const realBook = readBook(out40);
  const vatIdOf = new Map([...out40.matchAll(/<vatID>([^<]+)<\/vatID>\s*<vatDesc>[^<[]*\[([^\]]+)\]/g)].map((m) => [m[2]!.replace(/NL\/|\s/g, ''), m[1]!]));
  const info = {
    trialBalance: kb.rekeningen.map((r) => r.code),
    results: wv.rekeningen.map((r) => ({ code: r.code, soort: r.soort })),
    vat: btw.map((b) => ({ sectie: b.sectie, naam: b.naam, rubrieken: b.rubrieken, code: vatIdOf.get(b.rubrieken.join(',')) ?? '' })),
  };
  const openDocuments = new Set(
    ouderdom.documentenInBoekjaar.map((d) => {
      const hits = realBook.transactions.filter((t) => t.journal === 'Purchases' && t.date === d.datum && t.lines.some((l) => control.creditors.has(l.account) && l.cents === -d.openCents));
      if (hits.length !== 1) throw new Error('an open document of the aging report is not found once in the auditfile');
      return hits[0]!.nr;
    }),
  );
  const official = {
    kolommenbalans: { ...kb, rekeningen: [...kb.rekeningen, { code: '9999', beginbalansCents: -earlier, debetCents: 0, creditCents: 0, saldoCents: -earlier }] },
    balans: kb.rekeningen.filter((r) => bal.bladeren.some((b) => b.code === r.code)).map((r) => ({ code: r.code, saldoCents: bal.bladeren.find((b) => b.code === r.code)!.saldoCents })),
    eerdereJarenCents: earlier,
    winstEnVerlies: wv,
    btwOverzicht: btw,
    openstaandeCrediteuren: ouderdom,
  };
  const calculated = reportsOf(realBook, info, openDocuments);
  for (const report of Object.keys(official) as (keyof typeof official)[]) {
    if (!isDeepStrictEqual(calculated[report], official[report])) throw new Error(`our addition does not give the Moneybird figures: ${report}`);
  }
  if (bal.resultaatOpenstaandeBoekjaren.perJaar['2025'] !== wv.nettoresultaatCents) throw new Error('the balance sheet and the profit and loss disagree about 2025');

  // ----- Invented amounts and dates, and the reports that belong to them -----
  const book = inventBook(realBook, openDocuments);
  out40 = writeBook(out40, book);
  out32 = writeBook(out32, book);
  for (const text of [out40, out32]) if (!isDeepStrictEqual(readBook(text), book)) throw new Error('the written auditfile differs from the invented bookkeeping');
  const { eerdereJarenCents, balans: bladeren, ...reports } = reportsOf(book, info, openDocuments);
  const resultaat = reports.winstEnVerlies.nettoresultaatCents;
  const verwacht = {
    toelichting:
      'Verwachte uitkomst van de import van tests/fixtures/xaf/auditfile-4.0.xaf en auditfile-3.2.xaf. Alle bedragen en datums zijn verzonnen. Bedragen in centen; saldoCents is debet positief. Gemaakt door scripts/anonymize-xaf.ts met een eigen optelling (scripts/invent-xaf.ts), die eerst is gecontroleerd tegen de rapporten van Moneybird.',
    boekjaar: 2025,
    kolommenbalans: reports.kolommenbalans,
    balans: { bladeren, resultaatOpenstaandeBoekjaren: { getoondCents: eerdereJarenCents + resultaat, perJaar: { eerder: eerdereJarenCents, '2025': resultaat } } },
    winstEnVerlies: reports.winstEnVerlies,
    btwOverzicht: reports.btwOverzicht,
    openstaandeCrediteuren: reports.openstaandeCrediteuren,
  };
  const verwachtJson = `${JSON.stringify(verwacht, null, 2)}\n`;

  // ----- Leak check: no original value in anything that is written or committed -----
  // Words that are generic by construction: package and record names, and the words of the
  // allowlisted account and journal names (a line description "camera" is not a leak of "Camera").
  const STRUCTURE = new Set([
    'moneybird', 'invoice', 'payment', 'omschrijving', 'beginbalans', 'purchases', 'financialmutation', 'document', 'salesinvoice',
    'opening', 'balance', 'januari', 'februari', 'maart', 'april', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december',
    ...[...GENERIC_ACCOUNT_NAMES, ...GENERIC_JOURNAL].flatMap((n) => n.toLowerCase().split(/[\s/()]+/)),
  ]);
  // Every word of five or more characters of a replaced value, the administration and owner name, and
  // every number of six or more digits (KVK, phone, references).
  const tokens = [...a.originals]
    .flatMap((t) => [t, ...t.split(/[\s,;:()/[\]_.-]+/)])
    .filter((t) => /^\d{6,}$/.test(t) || ((t.length >= 5 || a.ownerName!.split(/\s+/).includes(t)) && !STRUCTURE.has(t.toLowerCase()) && !/^\d{4}-\d\d-\d\d$/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)));
  const reEscape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Case-insensitive; a word counts as a whole word ("invoice" is not in "invoices"), anything else as a substring.
  const found = (text: string, t: string) => new RegExp(/^[\p{L}]+$/u.test(t) ? `(?<![\\p{L}])${reEscape(t)}(?![\\p{L}])` : reEscape(t), 'iu').test(text);
  const outputs: [string, string][] = [
    ['auditfile-4.0.xaf', out40],
    ['auditfile-3.2.xaf', out32],
    ['verwacht.json', verwachtJson],
    ['scripts/anonymize-xaf.ts', readFileSync(import.meta.filename, 'utf8')],
  ];
  for (const t of new Set(tokens)) {
    for (const [name, text] of outputs) {
      if (found(text, t)) {
        // Only the shape of the value, never the value itself.
        const where = [...new Set([...text.matchAll(new RegExp(`<(\\w+)>[^<]*${reEscape(t)}`, 'giu'))].map((m) => m[1]))];
        const exactCase = text.includes(t);
        console.error('Lek in', name, t.replace(/\p{L}/gu, 'a').replace(/\d/g, '9'), 'in', where.join(',') || '?', exactCase ? '' : '(andere hoofdletters)');
        // The script is our own code, so its matching line numbers are safe to show.
        if (name.startsWith('scripts/')) console.error('regels', text.split('\n').flatMap((l, i) => (found(l, t) ? [i + 1] : [])).join(','));
        // In verwacht.json: only the JSON keys of the matching lines.
        if (name === 'verwacht.json') console.error('sleutels', text.split('\n').flatMap((l) => (found(l, t) ? [/"(\w+)":/.exec(l)?.[1] ?? '?'] : [])).join(','));
        throw new Error('an original value is still in the output; check the anonymisation');
      }
    }
  }

  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, 'auditfile-4.0.xaf'), out40);
  writeFileSync(path.join(OUT, 'auditfile-3.2.xaf'), out32);
  writeFileSync(path.join(OUT, 'verwacht.json'), verwachtJson);
  console.log(
    `XAF 4.0 en 3.2 geanonimiseerd: ${a.count('custSup')} relaties, ${a.count('docRef')} kenmerken, ${a.count('trNr')} transacties, ${a.count('salesNo')} verkoop- en ${a.count('purchaseNo')} inkoopnummers; ` +
      `verwacht: ${kb.rekeningen.length} rekeningen in de kolommenbalans, ${bladeren.length} op de balans, ${wv.rekeningen.length} in de resultatenrekening, ${btw.length} btw-regels, ${ouderdom.documentenInBoekjaar.length} open inkoopstukken; geschreven naar ${path.relative(ROOT, OUT)}`,
  );
}

main();
