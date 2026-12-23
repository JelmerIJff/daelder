import { BankFileError, type ParsedStatement, decodeBankFile, detectBankFormat } from './bank-statement';
import { parseCamt053 } from './camt053';
import { parseIngCsv } from './ing-csv';

/** Parses a bank file of any supported format. Throws BankFileError; never returns half a statement. */
export function parseBankFile(bytes: Uint8Array): ParsedStatement {
  if (bytes.length === 0) throw new BankFileError('Het bestand is leeg.');
  const text = decodeBankFile(bytes);
  return detectBankFormat(text) === 'camt053' ? parseCamt053(text) : parseIngCsv(text);
}
