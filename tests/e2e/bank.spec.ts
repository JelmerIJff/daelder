import { randomUUID } from 'node:crypto';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { createSalesInvoiceDraft, finalizeSalesInvoice } from '../../src/services/sales-invoices';
import { type Page, expect, test } from './test';
import { CAMT_FIXTURE, ingCsv } from '../helpers/bank';
import { camtBytes } from '../helpers/camt';
import { textPdf } from '../helpers/purchases';
import { bookInvoice, prepareInvoicing } from './bookkeeping';
import { addVirtualAuthenticator, createUserWithAdministration, ownerQuery, registerAndSignIn } from './helpers';
import { shot } from './mail/helpers';

// Bank: from an imported file to a booked journal entry with only the keyboard, then the other keys
// (private, reversing) and the import of a CAMT.053 file. Only anonymised or invented data.

const YEAR = new Date().getFullYear();

async function signUp(page: Page): Promise<string> {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);
  return administration;
}

async function importFile(page: Page, name: string, mimeType: string, buffer: Buffer | Uint8Array) {
  await page.goto('/bank');
  await page.getByTestId('import-input').setInputFiles({ name, mimeType, buffer: Buffer.from(buffer) });
  await expect(page.getByTestId('import-result').or(page.getByTestId('import-error')).first()).toBeVisible({ timeout: 20_000 });
}

async function journalLine(page: Page, account: string): Promise<{ debit: string; credit: string }> {
  const row = page.getByTestId('journal-entry').getByTestId('journal-line').filter({ hasText: account });
  await expect(row).toHaveCount(1);
  const cells = row.getByRole('cell');
  return { debit: ((await cells.nth(1).textContent()) ?? '').trim(), credit: ((await cells.nth(2).textContent()) ?? '').trim() };
}

test('from import to a booked journal entry with only the keyboard', async ({ page }) => {
  const administration = await signUp(page);

  // Company data, contact and a final invoice of EUR 242,00 (as in verkoop.spec.ts)
  await page.goto('/instellingen');
  await page.getByLabel('Adres', { exact: true }).fill('Dorpsstraat 1');
  await page.getByLabel('Postcode', { exact: true }).fill('1234 AB');
  await page.getByLabel('Plaats', { exact: true }).fill('Utrecht');
  await page.getByLabel('KVK-nummer').fill('12345678');
  await page.getByLabel('Btw-id').fill('NL123456789B01');
  await page.getByRole('button', { name: 'Bedrijfsgegevens opslaan' }).click();
  await expect(page.getByTestId('form-success').first()).toHaveText('Bedrijfsgegevens opgeslagen.');

  await page.goto('/contacten/nieuw');
  await page.getByLabel('Bedrijfsnaam').fill('Klant BV');
  await page.getByLabel('Adres', { exact: true }).fill('Kerkstraat 2');
  await page.getByLabel('Postcode', { exact: true }).fill('5678 CD');
  await page.getByLabel('Plaats', { exact: true }).fill('Amsterdam');
  await page.getByRole('button', { name: 'Contact aanmaken' }).click();
  await expect(page).toHaveURL(/\/contacten$/);

  await page.goto('/verkoop/nieuw');
  await page.getByLabel('Klant').selectOption({ label: 'Klant BV' });
  await page.getByLabel('Factuurdatum').fill(`${YEAR}-06-15`);
  await page.getByRole('button', { name: 'Concept maken' }).click();
  await expect(page).toHaveURL(/\/verkoop\/[0-9a-f-]{36}$/);
  const invoiceId = page.url().split('/').pop()!;
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  await page.getByLabel('Omschrijving regel 1').fill('Advieswerk');
  await page.getByLabel('Aantal regel 1').fill('2');
  await page.getByLabel('Prijs regel 1').fill('100,00');
  await page.getByLabel('Btw-code regel 1').selectOption({ label: 'V21 - Verkoop 21%' });
  await page.getByLabel('Omzetrekening regel 1').selectOption({ label: '8000 - Omzet' });
  await page.getByRole('button', { name: 'Opslaan', exact: true }).click();
  await expect(page.getByTestId('form-success')).toHaveText('Concept opgeslagen.');
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await page.getByRole('button', { name: 'Ja, definitief maken' }).click();
  await expect(page.getByTestId('invoice-number')).toHaveText(`${YEAR}-0001`, { timeout: 20_000 });
  await expect(page.getByTestId('open-amount')).toHaveText('EUR 242,00');

  // Import an invented ING CSV with the receipt of this invoice
  const csv = ingCsv('NL61TEST0009999999', [{ date: `${YEAR}-07-01`, amountCents: 24200, name: 'Klant BV', iban: 'NL91TEST0000000099', description: `Betaling factuur ${YEAR}-0001` }]);
  await importFile(page, 'ing.csv', 'text/csv', csv);
  await expect(page.getByTestId('count-new')).toHaveText('1');
  await expect(page.getByTestId('count-duplicate')).toHaveText('0');
  await expect(page.getByTestId('count-skipped')).toHaveText('0');
  await expect(page.getByTestId('bank-account')).toContainText('NL61TEST0009999999');
  await expect(page.getByTestId('unprocessed-count')).toHaveText('1 onverwerkt');

  // Process with the keyboard only (the file itself was chosen through the file input)
  await page.getByRole('button', { name: /Transacties verwerken/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/bank\/verwerken$/);
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  const suggestion = page.getByTestId('suggestion').first();
  await expect(suggestion).toContainText(`${YEAR}-0001`);
  await expect(suggestion).toContainText('het factuurnummer staat in de omschrijving');
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR 242,00');

  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await page.keyboard.press('1');
  await expect(suggestion).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  // The journal entry on the processed tab
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  await expect(page.getByTestId('journal-entry').getByTestId('journal-line')).toHaveCount(2);
  expect(await journalLine(page, 'Bank')).toEqual({ debit: 'EUR 242,00', credit: '' });
  expect(await journalLine(page, 'Debiteuren')).toEqual({ debit: '', credit: 'EUR 242,00' });
  const rows = await ownerQuery<{ amount_cents: string }>(
    `select l.amount_cents::text as amount_cents from journal_lines l join journal_entries e on e.id = l.entry_id where e.source_type = 'bank_transaction' and e.administration_id = (select id from administrations where name = $1) order by l.amount_cents`,
    [administration],
  );
  expect(rows.map((r) => Number(r.amount_cents))).toEqual([-24200, 24200]);

  // The invoice is paid
  await page.goto(`/verkoop/${invoiceId}`);
  await expect(page.getByTestId('open-amount')).toHaveText('Betaald');
});

/** Makes the draft on screen final and returns the id of the invoice. */
async function finalize(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await page.getByRole('button', { name: 'Ja, definitief maken' }).click();
  await expect(page.getByTestId('invoice-number')).toBeVisible({ timeout: 20_000 });
  return page.url().split('/').pop()!;
}

test('choosing yourself: an invoice of 100 and a credit note of 20 against a receipt of 80', async ({ page }) => {
  const administration = await signUp(page);
  await page.goto('/instellingen');
  await page.getByLabel('Adres', { exact: true }).fill('Dorpsstraat 1');
  await page.getByLabel('Postcode', { exact: true }).fill('1234 AB');
  await page.getByLabel('Plaats', { exact: true }).fill('Utrecht');
  await page.getByLabel('KVK-nummer').fill('12345678');
  await page.getByLabel('Btw-id').fill('NL123456789B01');
  await page.getByRole('button', { name: 'Bedrijfsgegevens opslaan' }).click();
  await expect(page.getByTestId('form-success').first()).toHaveText('Bedrijfsgegevens opgeslagen.');
  await page.goto('/contacten/nieuw');
  await page.getByLabel('Bedrijfsnaam').fill('Verzekeringsadviesmaatschappij Noordoost BV');
  await page.getByLabel('Adres', { exact: true }).fill('Kerkstraat 2');
  await page.getByLabel('Postcode', { exact: true }).fill('5678 CD');
  await page.getByLabel('Plaats', { exact: true }).fill('Amsterdam');
  await page.getByRole('button', { name: 'Contact aanmaken' }).click();
  await expect(page).toHaveURL(/\/contacten$/);

  const invoice = async (price: string) => {
    await page.goto('/verkoop/nieuw');
    await page.getByLabel('Klant').selectOption({ index: 1 });
    await page.getByLabel('Factuurdatum').fill(`${YEAR - 1}-06-15`);
    await page.getByRole('button', { name: 'Concept maken' }).click();
    await expect(page).toHaveURL(/\/verkoop\/[0-9a-f-]{36}$/);
    await page.getByRole('button', { name: 'Regel toevoegen' }).click();
    await page.getByLabel('Omschrijving regel 1').fill('Advieswerk');
    await page.getByLabel('Aantal regel 1').fill('1');
    await page.getByLabel('Prijs regel 1').fill(price);
    await page.getByLabel('Btw-code regel 1').selectOption({ label: 'V0 - Verkoop 0% binnenland' });
    await page.getByLabel('Omzetrekening regel 1').selectOption({ label: '8000 - Omzet' });
    await page.getByRole('button', { name: 'Opslaan', exact: true }).click();
    await expect(page.getByTestId('form-success')).toHaveText('Concept opgeslagen.');
    return finalize(page);
  };
  const small = await invoice('20,00');
  const big = await invoice('100,00');

  // The small one is paid first, so that its credit note is open on its own.
  const account = 'NL61TEST0009999999';
  const book = async (csv: Uint8Array) => {
    await importFile(page, 'ing.csv', 'text/csv', csv);
    await page.goto('/bank/verwerken');
    await expect(page.getByTestId('tx-row')).toHaveCount(1);
    await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  };
  const items = page.getByTestId('picker-item');
  const total = page.getByTestId('picker-total');
  await book(ingCsv(account, [{ date: `${YEAR - 1}-07-01`, amountCents: 2000, name: 'Iemand anders' }], 0));
  await expect(items).toHaveCount(2);
  await page.getByLabel('Zoeken in openstaande facturen en bonnen').fill('20,00');
  await expect(items).toHaveCount(1);
  await items.getByRole('checkbox').check();
  await expect(total).toContainText('precies het bedrag van de transactie');
  await expect(page.getByRole('button', { name: /^Boek op/ })).toBeEnabled();
  await shot(page, 'bank-zelf-kiezen');
  await page.getByRole('button', { name: /^Boek op/ }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  await page.goto(`/verkoop/${small}`);
  await expect(page.getByTestId('open-amount')).toHaveText('Betaald');
  await page.getByRole('button', { name: 'Creditfactuur maken' }).click();
  await expect(page).not.toHaveURL(new RegExp(small));
  const credit = await finalize(page);

  await page.setViewportSize({ width: 375, height: 800 });
  await importFile(page, 'ing.csv', 'text/csv', ingCsv(account, [{ date: `${YEAR - 1}-07-08`, amountCents: 8000, name: 'Verzekeringsadviesmaatschappij Noordoost BV' }], 2000));
  await page.goto('/bank/verwerken');
  await page.getByTestId('tx-row').first().click();
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  await expect(items).toHaveCount(2);
  const submit = page.getByRole('button', { name: /^(Kies eerst|Boek op)/ });
  await expect(submit).toBeDisabled();
  const creditItem = items.filter({ hasText: 'Creditfactuur' });
  await creditItem.getByRole('checkbox').check();
  await expect(total).toContainText('samen moet er iets te ontvangen zijn');
  await expect(submit).toBeDisabled();
  await creditItem.getByRole('checkbox').uncheck();
  await items.filter({ hasText: 'Verkoopfactuur' }).getByRole('checkbox').check();
  await expect(page.getByTestId('picker-stays-open')).toHaveText('Blijft open: EUR 20,00');
  await expect(page.getByTestId('difference')).toContainText('Restant open laten');
  await creditItem.getByRole('checkbox').check();
  await expect(page.getByTestId('difference')).toHaveCount(0);
  await expect(total).toContainText('Gekozen: EUR 80,00 van EUR 80,00.');
  await expect(page.getByRole('button', { name: 'Boek op 2 stukken' })).toBeEnabled();
  await shot(page, 'bank-zelf-kiezen-telefoon');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  // No key books while the list is open, and Escape goes back to the suggestions.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('item-picker')).toHaveCount(0);
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  await expect(items).toHaveCount(2);
  for (const box of await items.getByRole('checkbox').all()) await box.check();
  await page.getByRole('button', { name: 'Boek op 2 stukken' }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  for (const [id, open] of [[big, 'Betaald'], [credit, 'EUR 0,00']] as const) {
    await page.goto(`/verkoop/${id}`);
    await expect(page.getByTestId('open-amount')).toHaveText(open);
  }
  const rows = await ownerQuery<{ amount: number }>(
    `select l.amount_cents::int as amount from journal_lines l join bank_transactions t on t.journal_entry_id = l.entry_id where t.amount_cents = 8000 and t.administration_id = (select id from administrations where name = $1) order by l.amount_cents`,
    [administration],
  );
  expect(rows.map((r) => r.amount)).toEqual([-10_000, 2000, 8000]);
});

/** To set up through the services what takes many screens. */
async function ctxOf(administration: string) {
  const [of] = await ownerQuery<{ administration: string; user: string }>('select a.id as administration, m.user_id as "user" from administrations a join memberships m on m.administration_id = a.id where a.name = $1', [administration]);
  return { administrationId: of!.administration, userId: of!.user, source: 'ui' as const, requestId: randomUUID() };
}

/** A purchase invoice of EUR 121,00; the mocked extraction fills it in. Returns its id. */
async function bookPurchase(page: Page): Promise<string> {
  await page.goto('/inkoop');
  await page.getByTestId('upload-input').setInputFiles({ name: 'kosten.pdf', mimeType: 'application/pdf', buffer: Buffer.from(textPdf('Kosten betaaldienst')) });
  await expect(page).toHaveURL(/\/inkoop\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  const id = page.url().split('/').pop()!;
  await page.getByLabel('Kostenrekening regel 1').selectOption({ label: '4220 Hosting en domeinen' });
  await page.getByRole('button', { name: 'Boeken' }).click();
  await expect(page.getByTestId('open-amount')).toHaveText('EUR 121,00', { timeout: 20_000 });
  return id;
}

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('one transaction over more accounts: interest and repayment, and a payout with the costs withheld (B283)', async ({ page }) => {
  await signUp(page);
  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999999', [
    { date: `${YEAR}-03-05`, amountCents: -50_000, name: 'Kredietverstrekker' },
    { date: `${YEAR}-03-06`, amountCents: 9500, name: 'Betaaldienst' },
  ]));
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -500,00');
  const form = page.getByTestId('split-form');
  const field = (name: string, line: number) => form.getByLabel(`${name} regel ${line}`, { exact: true });
  const choose = async (line: number, search: string) => {
    await field('Rekening', line).fill(search);
    await field('Rekening', line).press('Enter');
    await expect(field('Btw-code', line)).toBeFocused();
  };
  const rest = page.getByTestId('split-rest');
  const submit = form.getByRole('button', { name: 'Verdeling boeken' });

  // What was chosen in the form for one account is the first line.
  await page.keyboard.press('d');
  await page.keyboard.type('bankkosten');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Verdelen over meer rekeningen' }).click();
  await expect(form.getByTestId('split-line')).toHaveCount(2);
  await expect(field('Rekening', 1)).toHaveValue('4520 - Bankkosten');
  await expect(field('Btw-code', 1)).toHaveValue('IGEEN - Inkoop zonder aftrekbare btw');
  await expect(field('Bedrag', 1)).toBeFocused();
  await expect(rest).toContainText('Nog te verdelen: EUR 500,00');
  await field('Bedrag', 1).fill('123,45');
  await expect(rest).toContainText('Nog te verdelen: EUR 376,55');
  // No key books or opens anything meanwhile.
  await form.getByRole('button', { name: 'Regel toevoegen' }).focus();
  for (const key of ['t', 'p', 'b', 'z']) await page.keyboard.press(key);
  await expect(form.getByTestId('split-line')).toHaveCount(2);
  await expect(page.getByTestId('tx-row')).toHaveCount(2);
  await choose(2, 'overige schulden');
  await field('Bedrag', 2).fill('400');
  await expect(rest).toContainText('Te veel verdeeld: EUR 23,45');
  await expect(submit).toBeDisabled();
  await field('Bedrag', 2).fill('376,55');
  await expect(rest).toContainText('Nog te verdelen: EUR 0,00');
  await shot(page, 'bank-verdelen');
  await submit.click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);

  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByTestId('tx-row').first().click();
  await expect(page.getByTestId('tx-amount')).toContainText('95,00');
  await page.getByRole('button', { name: /Direct boeken/ }).click();
  await page.getByRole('button', { name: 'Verdelen over meer rekeningen' }).click();
  await choose(1, '8000');
  await field('Bedrag', 1).fill('100');
  await choose(2, 'bankkosten');
  await field('Bedrag', 2).fill('-4,00');
  await form.getByRole('button', { name: 'Regel toevoegen' }).click();
  await choose(3, 'betalingsverschillen');
  await field('Bedrag', 3).fill('-1');
  await expect(rest).toContainText('Nog te verdelen: EUR 0,00');
  await expect(submit).toBeEnabled();
  await shot(page, 'bank-verdelen-telefoon');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await field('Bedrag', 3).fill('een euro');
  await expect(rest).toContainText('Regel 3: dit is geen bedrag.');
  await expect(submit).toBeDisabled();
  await form.getByRole('button', { name: 'Regel 3 verwijderen' }).click();
  await field('Bedrag', 2).fill('-5');
  await submit.click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await page.getByTestId('tx-row').filter({ hasText: 'Betaaldienst' }).click();
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR 95,00');
  expect(await journalLine(page, '1000 Bank')).toEqual({ debit: 'EUR 95,00', credit: '' });
  expect(await journalLine(page, '8000 Omzet')).toEqual({ debit: '', credit: 'EUR 82,64' });
  expect(await journalLine(page, 'Te betalen btw')).toEqual({ debit: '', credit: 'EUR 17,36' });
  expect(await journalLine(page, 'Bankkosten')).toEqual({ debit: 'EUR 5,00', credit: '' });
  await page.getByTestId('tx-row').filter({ hasText: 'Kredietverstrekker' }).click();
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -500,00');
  expect(await journalLine(page, 'Bankkosten')).toEqual({ debit: 'EUR 123,45', credit: '' });
  expect(await journalLine(page, 'Overige schulden')).toEqual({ debit: 'EUR 376,55', credit: '' });
});

test('a divided booking with VAT in a closed quarter asks first, and keeps the lines when the answer is no (B250, B283)', async ({ page }) => {
  const ctx = await ctxOf(await signUp(page));
  await closeVatQuarter(ctx, { year: YEAR - 1, quarter: 1 });
  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999999', [{ date: `${YEAR - 1}-02-10`, amountCents: -12_100, name: 'Leverancier' }]));
  await page.goto('/bank/verwerken');
  await page.getByRole('button', { name: /Direct boeken/ }).click();
  await page.getByRole('button', { name: 'Verdelen over meer rekeningen' }).click();
  for (const [n, search] of [[1, '4220'], [2, '4520']] as const) {
    const account = page.getByRole('combobox', { name: `Rekening regel ${n}` });
    await account.fill(search);
    await account.press('Enter');
    await expect(page.getByRole('combobox', { name: `Btw-code regel ${n}` })).toBeFocused();
    await page.getByLabel(`Bedrag regel ${n}`).fill('60,50');
  }
  const book = page.getByRole('button', { name: 'Verdeling boeken' });
  const question = page.getByTestId('confirm-vat-correction');
  await book.click();
  await expect(question).toBeVisible();
  await expect(book).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(page.getByLabel('Bedrag regel 2')).toHaveValue('60,50');
  await book.click();
  await question.getByRole('button').first().click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  expect(await journalLine(page, 'Te vorderen btw')).toEqual({ debit: 'EUR 10,50', credit: '' });
});

test('a payment that is too high stays as a credit on the invoice, and is paid back (B284)', async ({ page }) => {
  await signUp(page);
  await prepareInvoicing(page);
  const id = await bookInvoice(page, `${YEAR - 1}-06-15`);
  const number = (await page.getByTestId('invoice-number').textContent())!;
  const account = 'NL61TEST0009999999';
  await importFile(page, 'ing.csv', 'text/csv', ingCsv(account, [{ date: `${YEAR - 1}-07-01`, amountCents: 25_000, name: 'Klant BV', description: `Factuur ${number}` }], 0));
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('suggestion')).toHaveCount(1);
  await page.keyboard.press('1');
  const difference = page.getByTestId('difference');
  await expect(difference).toContainText(`Het tegoed van EUR 8,00 komt op verkoopfactuur ${number}.`);
  // Nothing can stay open, and nothing is chosen for the user: Enter books only after a choice.
  await expect(difference).not.toContainText('Restant open laten');
  await expect(difference.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Kies eerst wat er met het verschil gebeurt' })).toBeDisabled();
  await page.keyboard.press('r');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Kies eerst wat er met het verschil gebeurt: G, V of F.')).toBeVisible();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  await page.keyboard.press('g');
  await expect(difference.getByRole('radio', { name: /Laat staan als tegoed/ })).toBeChecked();
  await shot(page, 'bank-tegoed');
  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByTestId('tx-row').first().click();
  await expect(difference).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: `Boek op ${number}` }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  await page.goto(`/verkoop/${id}`);
  await expect(page.getByTestId('invoice-status')).toContainText('Betaald');
  await expect(page.getByTestId('open-amount')).toHaveText('EUR -8,00');
  await expect(page.getByTestId('document-credit')).toContainText('Er is EUR 8,00 te veel betaald. Dat is een tegoed van de klant.');
  await shot(page, 'factuur-tegoed-telefoon');
  expect(await sideways(page)).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 1280, height: 800 });
  await importFile(page, 'ing.csv', 'text/csv', ingCsv(account, [{ date: `${YEAR - 1}-07-08`, amountCents: -800, name: 'Klant BV' }], 25_000));
  await page.goto('/bank/verwerken');
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  await expect(page.getByTestId('picker-item')).toHaveCount(1);
  await expect(page.getByTestId('picker-item')).toContainText('Te veel betaald, staat als tegoed');
  await page.getByTestId('picker-item').getByRole('checkbox').check();
  await expect(page.getByTestId('picker-total')).toContainText('precies het bedrag van de transactie');
  await page.getByRole('button', { name: `Boek op ${number}` }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  await page.goto(`/verkoop/${id}`);
  await expect(page.getByTestId('open-amount')).toHaveText('Betaald');
  await expect(page.getByTestId('document-credit')).toHaveCount(0);
});

test('a payment in an earlier quarter than the VAT of its invoice says when the VAT on a prepayment is due (B284)', async ({ page }) => {
  await signUp(page);
  await prepareInvoicing(page);
  await bookInvoice(page, `${YEAR - 1}-07-02`);
  const number = (await page.getByTestId('invoice-number').textContent())!;
  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999999', [{ date: `${YEAR - 1}-06-28`, amountCents: 24_200, name: 'Klant BV', description: `Factuur ${number}` }], 0));
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('suggestion')).toHaveCount(1);
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  const warning = page.getByText(`Deze betaling is van 28-06-${YEAR - 1}, in het tweede kwartaal van ${YEAR - 1}. De btw van factuur ${number} staat in het derde kwartaal van ${YEAR - 1}.`);
  await expect(warning).toBeVisible();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  // It is long, so it stays until it is closed.
  await page.waitForTimeout(6000);
  await expect(warning).toBeVisible();
  await page.getByRole('button', { name: 'Close toast' }).click();
  await expect(warning).toHaveCount(0);
});

test('an invoice and a purchase invoice that are paid twice: the second payment is a credit on them (B284)', async ({ page }) => {
  test.setTimeout(60_000);
  await signUp(page);
  await prepareInvoicing(page);
  const sale = await bookInvoice(page, `${YEAR - 1}-06-15`);
  const number = (await page.getByTestId('invoice-number').textContent())!;
  const purchase = await bookPurchase(page);
  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999999', [
    { date: `${YEAR - 1}-07-01`, amountCents: 24_200, name: 'Klant BV' },
    { date: `${YEAR - 1}-07-02`, amountCents: -12_100, name: 'Voorbeeld Hosting B.V.' },
    { date: `${YEAR - 1}-07-03`, amountCents: 24_200, name: 'Klant BV' },
    { date: `${YEAR - 1}-07-04`, amountCents: -12_100, name: 'Voorbeeld Hosting B.V.' },
  ]));
  await page.goto('/bank/verwerken');
  for (const [amount, left] of [['EUR 242,00', 3], ['EUR -121,00', 2]] as const) {
    await expect(page.getByTestId('tx-amount')).toHaveText(amount);
    await expect(page.getByTestId('suggestion')).toHaveCount(1);
    await expect(page.getByTestId('paid-twice')).toHaveCount(0);
    await page.keyboard.press('1');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('tx-row')).toHaveCount(left);
  }

  // The app sees that the invoice was paid already.
  await expect(page.getByTestId('paid-twice')).toContainText('Dubbel betaald?');
  await shot(page, 'bank-dubbel-betaald');
  await page.getByRole('button', { name: `Boek als tegoed op factuur ${number}` }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);

  // The purchase invoice is looked up among what is paid.
  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByTestId('tx-row').first().click();
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  const items = page.getByTestId('picker-item');
  await expect(items).toHaveCount(1);
  const search = page.getByLabel('Zoeken in openstaande facturen en bonnen');
  await search.fill('hosting');
  await expect(page.getByTestId('picker-empty')).toHaveText('Niets gevonden.');
  await page.getByRole('checkbox', { name: 'Ook betaalde stukken' }).check();
  await expect(items).toHaveCount(1);
  await expect(items).toContainText('Betaald, totaal EUR 121,00');
  await items.getByRole('checkbox').check();
  const difference = page.getByTestId('difference');
  await expect(difference.getByRole('radio')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Kies eerst wat er met het verschil gebeurt' })).toBeDisabled();
  await difference.getByRole('radio', { name: 'Laat staan als tegoed' }).check();
  await expect(difference).toContainText('Het tegoed van EUR 121,00 komt op inkoopstuk');
  await shot(page, 'bank-betaald-stuk-telefoon');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: /^Boek op/ }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  await page.goto(`/inkoop/${purchase}`);
  await expect(page.getByTestId('purchase-status')).toContainText('Betaald');
  await expect(page.getByTestId('document-credit')).toContainText('Er is EUR 121,00 te veel betaald. Dat is jouw tegoed bij de leverancier.');
  await expect(page.getByTestId('open-amount')).toHaveText('EUR -121,00');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await page.goto(`/verkoop/${sale}`);
  await expect(page.getByTestId('open-amount')).toHaveText('EUR -242,00');
});

test('with a paid invoice next to an open one the screen offers only the credit, and names that invoice (B284)', async ({ page }) => {
  await signUp(page);
  await prepareInvoicing(page);
  await bookInvoice(page, `${YEAR - 1}-06-15`);
  const paid = (await page.getByTestId('invoice-number').textContent())!;
  const account = 'NL61TEST0009999999';
  await importFile(page, 'ing.csv', 'text/csv', ingCsv(account, [{ date: `${YEAR - 1}-07-01`, amountCents: 24_200, name: 'Klant BV' }], 0));
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('suggestion')).toHaveCount(1);
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  const sale = await bookInvoice(page, `${YEAR - 1}-06-20`);
  const open = (await page.getByTestId('invoice-number').textContent())!;

  await importFile(page, 'ing.csv', 'text/csv', ingCsv(account, [{ date: `${YEAR - 1}-07-08`, amountCents: 24_700, name: 'Klant BV' }], 24_200));
  await page.goto('/bank/verwerken');
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  const items = page.getByTestId('picker-item');
  const difference = page.getByTestId('difference');
  await items.filter({ hasText: open }).getByRole('checkbox').check();
  await expect(difference.getByRole('radio')).toHaveCount(3);
  await expect(difference).toContainText(`Het tegoed van EUR 5,00 komt op verkoopfactuur ${open}.`);
  await page.getByRole('checkbox', { name: 'Ook betaalde stukken' }).check();
  await page.getByLabel('Zoeken in openstaande facturen en bonnen').fill(paid);
  await items.filter({ hasText: paid }).getByRole('checkbox').check();
  await expect(difference).toContainText(`Het tegoed van EUR 5,00 komt op verkoopfactuur ${paid}.`);
  await expect(difference.getByRole('radio')).toHaveCount(1);
  await difference.getByRole('radio', { name: 'Laat staan als tegoed' }).check();
  await page.getByRole('button', { name: 'Boek op 2 stukken' }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  await page.goto(`/verkoop/${sale}`);
  await expect(page.getByTestId('open-amount')).toHaveText('Betaald');
});

test('choosing yourself: a payout on a sales invoice and the purchase invoice of the payment service', async ({ page }) => {
  await signUp(page);
  await prepareInvoicing(page);
  const sale = await bookInvoice(page, `${YEAR - 1}-06-15`);
  const purchase = `/inkoop/${await bookPurchase(page)}`;

  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999999', [{ date: `${YEAR - 1}-07-01`, amountCents: 12_100, name: 'Betaaldienst' }]));
  await page.goto('/bank/verwerken');
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  const items = page.getByTestId('picker-item');
  await expect(items).toHaveCount(2);
  const total = page.getByTestId('picker-total');
  await items.filter({ hasText: 'Inkoopstuk' }).getByRole('checkbox').check();
  await expect(total).toContainText('samen moet er iets te ontvangen zijn');
  await items.filter({ hasText: 'Verkoopfactuur' }).getByRole('checkbox').check();
  await expect(total).toContainText('Gekozen: EUR 121,00 van EUR 121,00.');
  await page.getByRole('button', { name: 'Boek op 2 stukken' }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');

  for (const url of [`/verkoop/${sale}`, purchase]) {
    await page.goto(url);
    await expect(page.getByTestId('open-amount')).toHaveText('Betaald');
  }
  await page.goto('/bank/verwerken');
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  expect(await journalLine(page, 'Debiteuren')).toEqual({ debit: '', credit: 'EUR 242,00' });
  expect(await journalLine(page, 'Crediteuren')).toEqual({ debit: 'EUR 121,00', credit: '' });
});

test('choosing yourself with more than 50 open documents: a booking takes 50, and the screen says so', async ({ page }) => {
  test.setTimeout(90_000);
  const administration = await signUp(page);
  await prepareInvoicing(page);
  const ctx = await ctxOf(administration);
  const [customer] = await ownerQuery<{ id: string }>('select id from contacts where administration_id = $1', [ctx.administrationId]);
  for (let n = 0; n < 52; n++) {
    const draft = await createSalesInvoiceDraft(ctx, { contactId: customer!.id, invoiceDate: `${YEAR - 1}-06-15`, lines: [{ description: 'Advieswerk', quantityMilli: 1000, unitPriceCents: 100 }] });
    await finalizeSalesInvoice(ctx, { id: draft.id });
  }
  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999999', [{ date: `${YEAR - 1}-07-01`, amountCents: 50 * 121, name: 'Klant BV' }]));
  await page.goto('/bank/verwerken');
  await page.getByRole('button', { name: 'Zelf kiezen' }).click();
  const items = page.getByTestId('picker-item');
  const total = page.getByTestId('picker-total');
  await expect(items).toHaveCount(50);
  await page.getByRole('button', { name: 'Toon alle 52' }).click();
  await expect(items).toHaveCount(52);
  for (let n = 0; n < 49; n++) await items.nth(n).getByRole('checkbox').check();
  await expect(total).not.toContainText('Meer dan 50');
  await expect(items.nth(51).getByRole('checkbox')).toBeEnabled();
  await items.nth(49).getByRole('checkbox').check();
  await expect(total).toContainText('Gekozen: EUR 60,50 van EUR 60,50.');
  await expect(total).toContainText('Meer dan 50 stukken kunnen niet in een boeking.');
  for (const n of [50, 51]) await expect(items.nth(n).getByRole('checkbox')).toBeDisabled();
  await page.getByRole('button', { name: 'Boek op 50 stukken' }).click();
  await expect(page.getByTestId('tx-empty')).toHaveText('Alles is verwerkt.');
  const [open] = await ownerQuery<{ n: number }>(
    `select count(*)::int as n from (select l.sales_invoice_id from journal_lines l join ledger_accounts a on a.id = l.ledger_account_id where l.administration_id = $1 and a.system_role = 'debtors' group by 1 having sum(l.amount_cents) <> 0) o`,
    [ctx.administrationId],
  );
  expect(open!.n).toBe(2);
});

test('the bank page shows the last files with the warnings of their import', async ({ page }) => {
  await signUp(page);
  const account = 'NL61TEST0009999999';
  await importFile(page, 'januari.xml', 'application/xml', camtBytes({ account, from: `${YEAR}-01-01`, openingCents: 100 }));
  await importFile(page, 'een-bestand-met-een-heel-lange-naam-zonder-spaties-van-de-bank.xml', 'application/xml', camtBytes({ account, from: `${YEAR}-01-02`, openingCents: 250 }));
  await page.goto('/bank');
  const files = page.getByTestId('recent-import');
  const toggle = page.getByRole('button', { name: 'Laatst ingelezen bestanden (1 met een waarschuwing)' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(files).toHaveCount(0);
  await toggle.click();
  await expect(files).toHaveCount(2);
  await expect(files.first()).toContainText('een-bestand-met-een-heel-lange-naam');
  await expect(files.first().getByTestId('recent-import-warnings')).toContainText('er ontbreken transacties');
  await expect(files.nth(1).getByTestId('recent-import-warnings')).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('CAMT.053 import, duplicates, private booking with p and reversing', async ({ page }) => {
  await signUp(page);

  await importFile(page, 'ing-camt053.xml', 'application/xml', CAMT_FIXTURE);
  const inserted = Number(await page.getByTestId('count-new').textContent());
  expect(inserted).toBeGreaterThan(1);
  await expect(page.getByTestId('unprocessed-count')).toHaveText(`${inserted} onverwerkt`);

  // The same file again adds nothing
  await importFile(page, 'ing-camt053.xml', 'application/xml', CAMT_FIXTURE);
  await expect(page.getByTestId('count-new')).toHaveText('0');
  await expect(page.getByTestId('count-duplicate')).toHaveText(String(inserted));

  // Account settings
  await page.getByLabel('Naam', { exact: true }).fill('Zakelijk ING');
  await page.getByRole('button', { name: 'Instellingen opslaan' }).click();
  await expect(page.getByTestId('form-success')).toHaveText('Bankrekening opgeslagen.');

  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(inserted);
  await expect(page.getByTestId('key-legend')).toBeVisible();
  const first = page.getByTestId('tx-row').first();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  const firstId = await first.getAttribute('data-tx-id');
  await expect(page.getByTestId('tx-detail')).toContainText('Zakelijk ING');

  // Navigation keys: down and up again, then private with p. Focus goes to the next transaction.
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('tx-row').nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('tx-counterparty')).toBeVisible();
  await page.keyboard.press('p');
  await expect(page.getByTestId('tx-row')).toHaveCount(inserted - 1);
  await expect(page.locator(`[data-tx-id="${firstId}"]`)).toHaveCount(0);
  await expect(page.getByTestId('tx-row').first()).toHaveAttribute('aria-selected', 'true');

  // Direct booking form with the keyboard: d, type to filter, Enter, Enter
  await expect(page.getByTestId('tx-detail')).not.toContainText('Laden...');
  await page.keyboard.press('d');
  await expect(page.getByTestId('direct-form')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('direct-form')).toHaveCount(0);

  // The private booking on the processed tab, and reversing it
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  await expect(page.getByTestId('journal-entry').getByTestId('journal-line')).toHaveCount(2);
  await expect(page.getByTestId('journal-entry')).toContainText('Bank');
  await page.getByRole('button', { name: 'Tegenboeken' }).click();
  await page.getByRole('button', { name: 'Tegenboeking bevestigen' }).click();
  await expect(page.getByTestId('tx-empty')).toBeVisible();

  await page.getByRole('tab', { name: /Onverwerkt/ }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(inserted);
  await expect(page.locator(`[data-tx-id="${firstId}"]`)).toHaveCount(1);
});

test('booking rules: create, switch off, edit and delete', async ({ page }) => {
  await signUp(page);
  await page.goto('/bank/regels');
  await page.getByLabel('Naam', { exact: true }).fill('Cloudhost');
  await page.getByLabel('Waarde', { exact: true }).fill('Cloudhost Noord');
  await page.getByRole('combobox', { name: 'Grootboekrekening' }).selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  const row = page.getByTestId('rule-row').filter({ hasText: 'Cloudhost' });
  await expect(row).toContainText('Aan');
  await row.getByRole('button', { name: 'Uitzetten' }).click();
  await expect(row).toContainText('Uit');
  await row.getByRole('button', { name: 'Wijzigen' }).click();
  await page.getByLabel('Naam', { exact: true }).fill('Cloudhost hosting');
  await page.getByRole('button', { name: 'Regel opslaan' }).click();
  await expect(page.getByTestId('rule-row').filter({ hasText: 'Cloudhost hosting' })).toHaveCount(1);
  await page.getByTestId('rule-row').getByRole('button', { name: 'Verwijderen' }).click();
  await page.getByRole('button', { name: 'Ja, verwijderen' }).click();
  await expect(page.getByTestId('rule-row')).toHaveCount(0);
});

test('direct booking with the keyboard: d, type to filter, Enter, Enter', async ({ page }) => {
  await signUp(page);
  const csv = ingCsv('NL61TEST0009999998', [{ date: `${YEAR}-03-05`, amountCents: -1000, name: 'Bank Kosten NV', iban: 'NL02TEST0000000077', description: 'Rekeninghouder pakket' }]);
  await importFile(page, 'ing.csv', 'text/csv', csv);
  await expect(page.getByTestId('count-new')).toHaveText('1');
  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -10,00');
  await page.keyboard.press('d');
  await expect(page.getByRole('combobox', { name: 'Grootboekrekening' })).toBeFocused();
  await page.keyboard.type('bankkosten');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('combobox', { name: 'Btw-code' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tx-empty')).toBeVisible();

  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  expect(await journalLine(page, 'Bankkosten')).toEqual({ debit: 'EUR 10,00', credit: '' });
  expect(await journalLine(page, '1000 Bank')).toEqual({ debit: '', credit: 'EUR 10,00' });
});

test('direct booking books the highlighted VAT code, and nothing when no code matches', async ({ page }) => {
  await signUp(page);
  const csv = ingCsv('NL61TEST0009999996', [
    { date: `${YEAR}-03-05`, amountCents: -10900, name: 'Boekhandel', iban: 'NL02TEST0000000088', description: 'Vakboek' },
    { date: `${YEAR}-03-06`, amountCents: -12100, name: 'Opleider', iban: 'NL02TEST0000000099', description: 'Cursus' },
  ]);
  await importFile(page, 'ing.csv', 'text/csv', csv);
  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  const vat = page.getByRole('combobox', { name: 'Btw-code' });
  const highlighted = page.getByRole('option', { selected: true });

  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -109,00');
  await page.keyboard.press('d');
  await expect(page.getByRole('combobox', { name: 'Grootboekrekening' })).toBeFocused();
  await page.keyboard.type('4600');
  // The pointer already rests where the list of VAT codes opens; that must not change the highlighted code
  const box = (await vat.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height + 20);
  await page.keyboard.press('Enter');
  await expect(vat).toBeFocused();
  await expect(highlighted).toHaveText('I21 - Inkoop 21%');
  await page.keyboard.press('ArrowDown');
  await expect(highlighted).toHaveText('I9 - Inkoop 9%');
  await page.keyboard.press('Enter');

  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -121,00');
  await page.keyboard.press('d');
  await expect(page.getByRole('combobox', { name: 'Grootboekrekening' })).toBeFocused();
  await page.keyboard.type('4600');
  await page.keyboard.press('Enter');
  await expect(vat).toBeFocused();
  await page.keyboard.type('bestaat niet');
  await expect(page.getByText('Geen resultaten')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('direct-form')).toBeVisible();

  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  expect(await journalLine(page, 'Opleiding en vakliteratuur')).toEqual({ debit: 'EUR 100,00', credit: '' });
  expect(await journalLine(page, 'Te vorderen btw')).toEqual({ debit: 'EUR 9,00', credit: '' });
});

test('a VAT code that asks the VAT id of the customer is not offered for a receipt or in a rule (B245)', async ({ page }) => {
  await signUp(page);
  const csv = ingCsv('NL61TEST0009999995', [
    { date: `${YEAR}-03-05`, amountCents: 100_000, name: 'Kunde GmbH', iban: 'NL02TEST0000000088', description: 'Rechnung' },
    { date: `${YEAR}-03-06`, amountCents: -10_000, name: 'Cloud Ltd', iban: 'NL02TEST0000000099', description: 'Hosting' },
  ]);
  await importFile(page, 'ing.csv', 'text/csv', csv);
  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  const vat = page.getByRole('combobox', { name: 'Btw-code' });
  const option = (code: string) => page.getByRole('option', { name: new RegExp(`^${code} - `) });

  await expect(page.getByTestId('tx-amount')).toHaveText('EUR 1.000,00');
  await page.keyboard.press('d');
  await expect(page.getByTestId('direct-invoice-codes')).toContainText('Maak dan een verkoopfactuur en koppel de ontvangst daaraan.');
  await vat.focus();
  await expect(option('V21')).toBeVisible();
  for (const code of ['VEUD', 'VVERL']) await expect(option(code)).toHaveCount(0);

  // An account with such a code of its own: a choice to make, and why. It goes with the account that brought it.
  const form = page.getByTestId('direct-form');
  const account = form.getByRole('combobox', { name: 'Grootboekrekening' });
  const choose = async (code: string) => {
    await account.click();
    await page.keyboard.type(code);
    await page.keyboard.press('Enter');
    await expect(vat).toBeFocused();
  };
  await choose('8100');
  await expect(vat).toHaveValue('');
  await expect(form).toContainText('Btw-code VEUD vraagt het btw-id van de klant, en een banktransactie heeft geen klant.');
  await shot(page, 'bank-geweigerde-btw-code');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press('Enter');
  await expect(form).toBeVisible();
  await choose('1690');
  await expect(vat).toHaveValue('Geen btw');
  await expect(form).not.toContainText('VEUD');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // Money going out keeps the codes for a service from abroad, without the text about an invoice.
  await page.getByTestId('tx-row').filter({ hasText: 'Cloud Ltd' }).click();
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -100,00');
  await page.getByRole('button', { name: /Direct boeken/ }).click();
  await expect(page.getByTestId('direct-form')).toBeVisible();
  await expect(page.getByTestId('direct-invoice-codes')).toHaveCount(0);
  await vat.focus();
  await expect(option('IEUD')).toBeVisible();

  await page.goto('/bank/regels');
  const codes = page.getByRole('combobox', { name: 'Btw-code' }).locator('option');
  await expect(codes.filter({ hasText: 'V21 - ' })).toHaveCount(1);
  await expect(codes.filter({ hasText: /VEUD|VVERL/ })).toHaveCount(0);
});

test('a rule from before with such a VAT code says what to do, is not booked, and keeps its code on the form until it is changed (B245)', async ({ page }) => {
  const administration = await signUp(page);
  await page.goto('/bank/regels');
  await page.getByLabel('Naam', { exact: true }).fill('Duitse klant');
  await page.getByLabel('Waarde', { exact: true }).fill('Kunde');
  await page.getByRole('combobox', { name: 'Grootboekrekening' }).selectOption({ label: '8000 - Omzet' });
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  const row = page.getByTestId('rule-row').filter({ hasText: 'Duitse klant' });
  await expect(row).toHaveCount(1);
  const changed = await ownerQuery<{ id: string }>(
    `update booking_rules r set vat_code_id = c.id from vat_codes c, administrations a
      where a.name = $1 and r.administration_id = a.id and c.administration_id = a.id and c.code = 'VEUD' returning r.id`,
    [administration],
  );
  expect(changed).toHaveLength(1);

  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999994', [{ date: `${YEAR}-03-05`, amountCents: 100_000, name: 'Kunde GmbH', iban: 'NL02TEST0000000088', description: 'Rechnung' }]));
  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  await expect(page.getByTestId('proposal-refusal')).toContainText('Dit voorstel kan niet worden geboekt. Btw-code VEUD vraagt het btw-id van de klant');
  await expect(page.getByTestId('rule-proposal')).not.toContainText('Enter boekt dit voorstel');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-sonner-toast]')).toContainText('Maak een verkoopfactuur');
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  // The direct form does not take the code over.
  await page.keyboard.press('d');
  await expect(page.getByRole('combobox', { name: 'Btw-code' })).not.toHaveValue(/VEUD/);

  await page.goto('/bank/regels');
  await row.getByRole('button', { name: 'Wijzigen' }).click();
  const code = page.getByRole('combobox', { name: 'Btw-code' });
  await expect(code.locator('option:checked')).toHaveText('VEUD - Verkoop diensten EU, btw verlegd');
  await expect(page.getByText('Maak een verkoopfactuur voor deze klant')).toBeVisible();
  await page.getByRole('button', { name: 'Regel opslaan' }).click();
  await expect(page.getByTestId('form-error')).toContainText('btw-id van de klant');
  await code.selectOption({ label: 'V21 - Verkoop 21%' });
  await page.getByRole('button', { name: 'Regel opslaan' }).click();
  await expect(row).toContainText('(V21)');
});

test('a direct booking never leaves the VAT out unnoticed when a code is archived (B298)', async ({ page }) => {
  test.slow();
  const administration = await signUp(page);
  await page.goto('/bank/regels');
  await page.getByLabel('Naam', { exact: true }).fill('Hosting');
  await page.getByLabel('Waarde', { exact: true }).fill('Cloudhost');
  await page.getByRole('combobox', { name: 'Grootboekrekening' }).selectOption({ label: '4220 - Hosting en domeinen' });
  await page.getByRole('combobox', { name: 'Btw-code' }).selectOption({ label: 'I21 - Inkoop 21%' });
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  const rule = page.getByTestId('rule-row').filter({ hasText: 'Hosting' });
  await expect(rule).toHaveCount(1);
  await ownerQuery(`update vat_codes v set archived_at = now() from administrations a where a.id = v.administration_id and a.name = $1 and v.code = 'I21'`, [administration]);

  await importFile(page, 'ing.csv', 'text/csv', ingCsv('NL61TEST0009999993', [
    { date: `${YEAR}-02-01`, amountCents: -1210, name: 'Cloudhost Noord B.V.', iban: 'NL02TEST0000000055' },
    { date: `${YEAR}-02-02`, amountCents: -2420, name: 'Opleider', iban: 'NL02TEST0000000056' },
  ]));
  await page.getByRole('button', { name: /Transacties verwerken/ }).click();
  const account = page.getByRole('combobox', { name: 'Grootboekrekening' });
  const vat = page.getByRole('combobox', { name: 'Btw-code' });
  const highlighted = page.getByRole('option', { selected: true });
  const form = page.getByTestId('direct-form');

  await page.getByTestId('tx-row').filter({ hasText: 'Cloudhost' }).click();
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -12,10');
  await expect(page.getByTestId('proposal-refusal')).toHaveText('Dit voorstel kan niet worden geboekt. Boekingsregel "Hosting" gebruikt btw-code I21, en die is gearchiveerd. Kies bij de boekingsregel een andere btw-code.');
  await page.getByRole('button', { name: /Direct boeken/ }).click();
  await expect(account).toHaveValue('4220 - Hosting en domeinen');
  await expect(vat).toHaveValue('');
  await expect(form).toContainText('Btw-code I21 van deze boekingsregel is gearchiveerd. Kies een btw-code.');
  // The same account again and Enter on the empty field book nothing.
  await account.focus();
  await page.keyboard.press('Enter');
  await expect(vat).toBeFocused();
  await expect(highlighted).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(form).toBeVisible();
  await expect(vat).toHaveValue('');
  await shot(page, 'bank-gearchiveerde-btw-code');
  await page.keyboard.press('ArrowDown');
  await expect(highlighted).toHaveText('Geen btw');
  await page.keyboard.type('I9');
  await expect(highlighted).toHaveText('I9 - Inkoop 9%');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tx-row')).toHaveCount(1);

  // The default code of an account, also on a line of a divided booking.
  await expect(page.getByTestId('tx-amount')).toHaveText('EUR -24,20');
  await page.keyboard.press('d');
  await expect(account).toBeFocused();
  await page.keyboard.type('4600');
  await page.keyboard.press('Enter');
  await expect(vat).toBeFocused();
  await expect(form).toContainText('Btw-code I21 van deze rekening is gearchiveerd. Kies een btw-code.');
  await page.getByRole('button', { name: 'Verdelen over meer rekeningen' }).click();
  const split = page.getByTestId('split-form');
  await expect(split).toContainText('Btw-code I21 van deze rekening is gearchiveerd. Kies een btw-code.');
  await split.getByLabel('Bedrag regel 1').fill('20,00');
  const second = split.getByRole('combobox', { name: 'Rekening regel 2' });
  await second.click();
  await page.keyboard.type('bankkosten');
  await page.keyboard.press('Enter');
  await split.getByLabel('Bedrag regel 2').fill('4,20');
  await expect(page.getByTestId('split-rest')).toHaveText('Nog te verdelen: EUR 0,00. Kies een btw-code bij regel 1.');
  const book = split.getByRole('button', { name: 'Verdeling boeken' });
  await expect(book).toBeDisabled();
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  const first = split.getByRole('combobox', { name: 'Btw-code regel 1' });
  await first.click();
  await page.getByRole('option', { name: 'Geen btw' }).click();
  await expect(split).not.toContainText('gearchiveerd');
  await book.click();
  await expect(page.getByTestId('tx-empty')).toBeVisible();

  // The rule keeps its code when it is switched off.
  await page.goto('/bank/regels');
  await rule.getByRole('button', { name: 'Wijzigen' }).click();
  await expect(page.getByRole('combobox', { name: 'Btw-code' }).locator('option:checked')).toHaveText('I21 - Inkoop 21% (gearchiveerd)');
  await page.getByLabel('Naam', { exact: true }).fill('Hosting en domeinen');
  await page.getByRole('button', { name: 'Regel opslaan' }).click();
  await expect(page.getByTestId('rule-row').filter({ hasText: 'Hosting en domeinen' })).toContainText('(I21)');
  await expect(page.getByTestId('form-error')).toHaveCount(0);
});

test('a rule proposes, "Bevestig alle voorstellen" books with the VAT warning, and an account can be archived', async ({ page }) => {
  await signUp(page);
  await page.goto('/bank/regels');
  await page.getByLabel('Naam', { exact: true }).fill('Hosting');
  await page.getByLabel('Waarde', { exact: true }).fill('Cloudhost');
  await page.getByRole('combobox', { name: 'Grootboekrekening' }).selectOption({ label: '4220 - Hosting en domeinen' });
  await page.getByRole('combobox', { name: 'Btw-code' }).selectOption({ label: 'I21 - Inkoop 21%' });
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  await expect(page.getByTestId('rule-row').filter({ hasText: 'Hosting' })).toHaveCount(1);

  const csv = ingCsv('NL61TEST0009999997', [
    { date: `${YEAR}-02-01`, amountCents: -1210, name: 'Cloudhost Noord B.V.', iban: 'NL02TEST0000000055' },
    { date: `${YEAR}-02-02`, amountCents: -999, name: 'Iemand anders', iban: 'NL02TEST0000000056' },
  ]);
  await importFile(page, 'ing.csv', 'text/csv', csv);
  await expect(page.getByTestId('count-new')).toHaveText('2');
  await page.goto('/bank');
  await page.getByRole('button', { name: 'Bevestig alle voorstellen' }).click();
  await page.getByRole('button', { name: 'Ja, boek alles' }).click();
  const result = page.getByTestId('confirm-all-result');
  await expect(result).toContainText('1 transactie geboekt.');
  await expect(page.getByTestId('confirm-all-warnings')).toContainText('Btw geboekt zonder factuur of bon');
  await expect(page.getByTestId('unprocessed-count')).toHaveText('1 onverwerkt');

  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('bank-account').getByRole('button', { name: 'Archiveren' }).click();
  await expect(page.getByTestId('bank-account')).toHaveCount(0);
  await page.getByTestId('archived-account').getByRole('button', { name: 'Terugzetten' }).click();
  await expect(page.getByTestId('bank-account')).toHaveCount(1);
  await expect(page.getByTestId('archived-account')).toHaveCount(0);
});

test('a key pressed at the moment a transaction appears counts', async ({ page }) => {
  await signUp(page);
  await importFile(page, 'ing-camt053.xml', 'application/xml', CAMT_FIXTURE);
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('tx-counterparty')).toBeVisible();

  // Press d in the same task as the one that puts the next transaction on screen, sooner than anyone can.
  await page.evaluate(() => {
    const shown = () => document.querySelector('[data-testid="tx-counterparty"]');
    let gone = false;
    const observer = new MutationObserver(() => {
      if (!shown()) gone = true;
      else if (gone) {
        observer.disconnect();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('direct-form')).toBeVisible();
});

test('a payment from a csv and a CAMT file: the round points at it, and marked as a duplicate it does not count', async ({ page }) => {
  const administration = await signUp(page);
  const account = 'NL61TEST0009999999';
  const payment = { date: `${YEAR}-02-03`, amountCents: -2500, name: 'Cloudhost Noord', description: 'Hosting februari' };
  // The CAMT file does not give the IBAN, so the import cannot see that it is the same payment.
  await importFile(page, 'feb.csv', 'text/csv', ingCsv(account, [{ ...payment, iban: 'NL02XBNK0000000001' }], 0));
  await importFile(page, 'feb.xml', 'application/xml', camtBytes({ account, from: `${YEAR}-02-01`, to: `${YEAR}-02-28`, openingCents: 0, txs: [payment] }));
  await expect(page.getByTestId('unprocessed-count')).toHaveText('2 onverwerkt');

  await page.goto('/bank/bijwerken');
  const mismatch = page.getByTestId('round-mismatch');
  await expect(mismatch).toContainText('Er staat misschien 1 transactie dubbel in. Kijk daar eerst naar.');
  await expect(mismatch).not.toContainText('Er mist iets');
  await mismatch.getByRole('link').click();

  // The link opens the one that was stored later.
  const rows = page.getByTestId('tx-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(rows.nth(1).getByTestId('duplicate-label')).toHaveText('Mogelijk dubbel');
  await expect(rows.nth(0).getByTestId('duplicate-label')).toHaveCount(0);
  await expect(page.getByTestId('possible-duplicate')).toContainText(`Cloudhost Noord, Hosting februari van 03-02-${YEAR}, EUR -25,00 (nog niet geboekt)`);
  await page.getByRole('button', { name: 'Markeer als dubbel' }).click();
  await expect(page.getByTestId('duplicate-form')).toContainText(`Is dit dezelfde betaling als Cloudhost Noord, Hosting februari van 03-02-${YEAR}, EUR -25,00?`);
  await expect(page.getByTestId('duplicate-final')).toHaveCount(0);
  await page.getByRole('button', { name: 'Annuleren' }).click();
  await expect(page.getByTestId('duplicate-form')).toHaveCount(0);
  await page.getByRole('button', { name: 'Markeer als dubbel' }).click();
  await page.getByRole('button', { name: 'Ja, het is een dubbele' }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Bank, nog 1 te verwerken' })).toBeVisible();

  await page.goto('/bank/bijwerken');
  await expect(page.getByTestId('round-balance')).toHaveText('Saldo klopt');
  await expect(mismatch).toHaveCount(0);

  // It is kept among the processed ones, and can come back.
  await page.goto('/bank/verwerken');
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByTestId('duplicate-label')).toHaveText('Dubbel, telt niet mee');
  await expect(page.getByTestId('tx-duplicate')).toContainText('Deze transactie telt niet mee: ze is een dubbele van Cloudhost Noord');
  await page.getByRole('button', { name: 'Toch niet dubbel' }).click();
  await expect(page.getByTestId('tx-empty')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bank, nog 2 te verwerken' })).toBeVisible();

  // In a closed year the mark cannot go again, and the screen says so beforehand.
  await ownerQuery("insert into period_locks (administration_id, kind, start_date, end_date) select id, 'full', $2, $3 from administrations where name = $1", [administration, `${YEAR}-01-01`, `${YEAR}-02-28`]);
  await page.goto('/bank/verwerken');
  await rows.nth(1).click();
  await page.getByRole('button', { name: 'Markeer als dubbel' }).click();
  await expect(page.getByTestId('duplicate-final')).toContainText('Dit is definitief');
  await page.getByRole('button', { name: 'Ja, het is een dubbele' }).click();
  await expect(rows).toHaveCount(1);
  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(page.getByTestId('tx-duplicate')).toContainText('De markering kan er niet meer af');
  await expect(page.getByRole('button', { name: 'Toch niet dubbel' })).toHaveCount(0);
});

test('without a hint the user chooses the other transaction and marks this one as a duplicate', async ({ page }) => {
  await signUp(page);
  const account = 'NL61TEST0009999999';
  const payment = { date: `${YEAR}-02-03`, amountCents: -2500, name: 'Cloudhost Noord', description: 'Hosting februari' };
  // Both files give an IBAN, and another one: the import sees two payments.
  await importFile(page, 'een.csv', 'text/csv', ingCsv(account, [{ ...payment, iban: 'NL02XBNK0000000001' }, { ...payment, date: `${YEAR}-02-04`, name: 'Bakker Zuid' }], 0));
  await importFile(page, 'twee.csv', 'text/csv', ingCsv(account, [{ ...payment, name: 'Cloudhost', iban: 'NL02XBNK0000000002' }], 0));

  await page.goto('/bank/verwerken');
  const rows = page.getByTestId('tx-row');
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId('duplicate-label')).toHaveCount(0);
  const start = page.getByRole('button', { name: 'Dit is een dubbele' });
  // The only payment of its day has nothing to choose from.
  await rows.nth(2).click();
  await expect(page.getByTestId('tx-counterparty')).toHaveText('Bakker Zuid');
  await expect(start).toHaveCount(0);

  await rows.nth(1).click();
  await expect(page.getByTestId('possible-duplicate')).toHaveCount(0);
  await start.click();
  const choice = page.getByTestId('duplicate-candidates');
  await expect(choice).toBeFocused();
  await expect(choice).toContainText('Het kunnen ook twee echte betalingen zijn');
  const candidate = page.getByTestId('duplicate-candidate');
  await expect(candidate).toHaveCount(1);
  await expect(candidate).toContainText('Cloudhost Noord, Hosting februari');
  await expect(candidate).toContainText('NL02XBNK0000000001 · nog niet geboekt · uit een ander bestand (een.csv)');
  // Escape goes back, and while the question is open no key books.
  await page.keyboard.press('Escape');
  await expect(choice).toHaveCount(0);
  await start.click();
  await candidate.click();
  const question = page.getByTestId('duplicate-form');
  await expect(question).toBeFocused();
  await expect(question).toContainText(`Is dit dezelfde betaling als Cloudhost Noord, Hosting februari van 03-02-${YEAR}, EUR -25,00?`);
  await page.keyboard.press('p');
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: 'Ja, het is een dubbele' }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Bank, nog 2 te verwerken' })).toBeVisible();

  await page.getByRole('tab', { name: 'Verwerkt', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('tx-duplicate')).toContainText('ze is een dubbele van Cloudhost Noord, Hosting februari');
});

test('a payment that is booked twice: the round and the transaction say so, and reversed it can be marked', async ({ page }) => {
  await signUp(page);
  const account = 'NL61TEST0009999999';
  const payment = { date: `${YEAR}-02-03`, amountCents: -2500, name: 'Cloudhost Noord', description: 'Hosting februari' };
  await importFile(page, 'feb.csv', 'text/csv', ingCsv(account, [{ ...payment, iban: 'NL02XBNK0000000001' }], 0));
  await importFile(page, 'feb.xml', 'application/xml', camtBytes({ account, from: `${YEAR}-02-01`, to: `${YEAR}-02-28`, openingCents: 0, txs: [payment] }));
  await page.goto('/bank/verwerken');
  const rows = page.getByTestId('tx-row');
  await expect(rows).toHaveCount(2);
  for (const left of [1, 0]) {
    await page.getByRole('button', { name: /^Privé/ }).click();
    await expect(rows).toHaveCount(left);
  }

  await page.goto('/bank/bijwerken');
  const mismatch = page.getByTestId('round-mismatch');
  await expect(mismatch).toContainText('Er is misschien 1 betaling twee keer geboekt. Kijk daar eerst naar.');
  await expect(mismatch).not.toContainText('Er mist iets');
  await expect(mismatch).not.toContainText('dubbel in');
  await mismatch.getByRole('link').click();

  // The link opens the one that was stored later, among the processed ones.
  await expect(page.getByRole('tab', { name: 'Verwerkt', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('duplicate-label')).toHaveText('Mogelijk dubbel geboekt');
  const notice = page.getByTestId('booked-twice');
  await expect(notice).toContainText('Deze betaling lijkt twee keer te zijn ingelezen en geboekt.');
  await expect(notice).toContainText('Boek deze boeking dan tegen.');
  await expect(page.getByRole('button', { name: 'Markeer als dubbel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dit is een dubbele' })).toHaveCount(0);
  const later = page.url();

  // To the other one, which has the IBAN and no notice of its own, and back.
  await notice.getByRole('link').click();
  await expect(page.getByTestId('tx-detail')).toContainText('NL02XBNK0000000001');
  expect(page.url()).not.toBe(later);
  await expect(page.getByTestId('journal-entry')).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.goBack();
  await expect(notice).toBeVisible();

  await page.getByRole('button', { name: 'Tegenboeken' }).click();
  await page.getByRole('button', { name: 'Tegenboeking bevestigen' }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('duplicate-label')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Onverwerkt', exact: true }).click();
  await expect(page.getByTestId('possible-duplicate')).toContainText('(geboekt)');
  await page.getByRole('button', { name: 'Markeer als dubbel' }).click();
  await page.getByRole('button', { name: 'Ja, het is een dubbele' }).click();
  await expect(page.getByTestId('tx-empty')).toBeVisible();
  await page.goto('/bank/bijwerken');
  await expect(page.getByTestId('round-balance')).toHaveText('Saldo klopt');
  await expect(mismatch).toHaveCount(0);
});

test('a payment that is booked twice in a closed year: the screen says that it cannot be reversed, without a button (B241)', async ({ page }) => {
  const ctx = await ctxOf(await signUp(page));
  const account = 'NL61TEST0009999999';
  const year = YEAR - 1;
  const payment = { date: `${year}-02-03`, amountCents: -2500, name: 'Cloudhost Noord', description: 'Hosting februari' };
  await importFile(page, 'feb.csv', 'text/csv', ingCsv(account, [{ ...payment, iban: 'NL02XBNK0000000001' }], 0));
  await importFile(page, 'feb.xml', 'application/xml', camtBytes({ account, from: `${year}-02-01`, to: `${year}-02-28`, openingCents: 0, txs: [payment] }));
  await page.goto('/bank/verwerken');
  const rows = page.getByTestId('tx-row');
  await expect(rows).toHaveCount(2);
  for (const left of [1, 0]) {
    await page.getByRole('button', { name: /^Privé/ }).click();
    await expect(rows).toHaveCount(left);
  }
  for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(ctx, { year, quarter });
  await closeFiscalYear(ctx, { year });

  await page.goto('/bank/bijwerken');
  await page.getByTestId('round-mismatch').getByRole('link').click();
  const notice = page.getByTestId('booked-twice');
  await expect(notice).toContainText(`Het boekjaar ${year} is afgesloten. Tegenboeken kan pas nadat de eigenaar het jaar heeft heropend. Zijn het twee echte betalingen, dan hoef je niets te doen.`);
  await expect(notice).not.toContainText('Boek deze boeking dan tegen.');
  await expect(page.getByTestId('journal-entry')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tegenboeken' })).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
