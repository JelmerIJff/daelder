import { BankFileError, type ParsedStatement, type ParsedTransaction, decodeBankFile, detectBankFormat } from './bank-statement';
import { parseCamt053 } from './camt053';
import { parseIngCsv } from './ing-csv';

/** Parses a bank file of any supported format. Throws BankFileError; never returns half a statement. */
export function parseBankFile(bytes: Uint8Array): ParsedStatement {
  if (bytes.length === 0) throw new BankFileError('Het bestand is leeg.');
  const text = decodeBankFile(bytes);
  const statement = detectBankFormat(text) === 'camt053' ? parseCamt053(text) : parseIngCsv(text);
  return { ...statement, transactions: statement.transactions.map(withShortText) };
}

const cut = (s: string | null, max: number) => s?.slice(0, max) ?? null;

/** Text that is searched and shown again later has a limit; the whole text stays in `raw`. References have 35 characters in SEPA. */
function withShortText(t: ParsedTransaction): ParsedTransaction {
  return {
    ...t,
    counterpartyName: cut(t.counterpartyName, 500),
    counterpartyIban: cut(t.counterpartyIban, 100),
    description: cut(t.description, 2000),
    paymentReference: cut(t.paymentReference, 500),
    endToEndId: cut(t.endToEndId, 500),
    mandateId: cut(t.mandateId, 500),
    bankReference: cut(t.bankReference, 500),
    transactionCode: cut(t.transactionCode, 500),
  };
}
