import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ingCsv } from '../helpers/bank';
import { insertEarly } from '../helpers/early-entry';
import { miniXaf } from '../helpers/mini-xaf';
import { expect, test } from './test';
import { expectNoSidewaysScroll } from './access';
import { addVirtualAuthenticator, createUserWithAdministration, ownerQuery, registerAndSignIn } from './helpers';

// XAF import through the UI with the anonymised auditfile and the suggested mapping.

const FILE = path.resolve(import.meta.dirname, '../fixtures/xaf/auditfile-4.0.xaf');

test('import an auditfile with the suggested mapping', async ({ page }) => {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);

  await page.goto('/instellingen/import');
  await expect(page.getByRole('heading', { name: 'Boekhouding importeren (XAF)' })).toBeVisible();
  await page.getByLabel('Auditfile (.xaf)').setInputFiles(FILE);

  const preview = page.getByTestId('import-preview');
  await expect(preview).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('preview-format')).toHaveText('XAF 4.0');
  await expect(page.getByTestId('preview-year')).toHaveText('2025');
  await expect(page.getByTestId('account-mapping').getByTestId('account-row').first()).toBeVisible();
  await expect(page.getByTestId('open-items-preview')).toBeVisible();
  await expect(page.getByTestId('import-warning')).toContainText('alleen-lezen');
  await expect(page.getByTestId('preview-blockers')).toHaveCount(0);
  await expect(page.getByTestId('preview-missing-opening')).toHaveCount(0);
  await expect(page.getByTestId('starts-at-zero')).toHaveCount(0);

  // The suggestions are preselected: the confirm button is enabled
  const confirm = page.getByTestId('import-confirm');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await page.getByRole('button', { name: 'Ja, importeren' }).click();

  await expect(page.getByTestId('import-result')).toContainText('Import voltooid: boekjaar 2025', { timeout: 60_000 });
  await expect(page.getByTestId('previous-imports').getByRole('row').filter({ hasText: '2025' })).toBeVisible();
  // The file itself can be downloaded again, as it was uploaded.
  const original = await page.request.get((await page.getByRole('link', { name: 'Auditfile downloaden' }).getAttribute('href'))!);
  expect([original.status(), original.headers()['content-disposition']]).toEqual([200, expect.stringMatching(/^attachment/)]);
  expect((await original.body()).equals(readFileSync(FILE))).toBe(true);
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoSidewaysScroll(page);
  await page.setViewportSize(size);

  // Reports: the imported balance sheet balances
  await page.goto('/rapporten/balans?datum=2025-12-31');
  await expect(page.getByTestId('balance-status')).toHaveText('De balans is in evenwicht.');
  await expect(page.getByTestId('balance-warning')).toHaveCount(0);

  // What the previous package called an entry is on the entry, and finds it (B288).
  await page.goto('/rapporten/journaal');
  await page.getByLabel('Zoeken').fill('T0042');
  await page.getByRole('button', { name: 'Tonen' }).click();
  await expect(page.getByTestId('journal-entry-item')).toHaveCount(1);
  await expect(page.getByTestId('previous-package')).toHaveText(/^In het vorige pakket: dagboek .+, boeking T0042, document KENMERK-\d{4}\.$/);
  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoSidewaysScroll(page);
  await page.setViewportSize(size);
  await page.goto('/rapporten/journaal?bron=opening_balance');
  await expect(page.getByTestId('journal-entry-item')).toHaveCount(1);
  await expect(page.getByTestId('previous-package')).toHaveCount(0);

  // The anonymised auditfile has four open purchase documents (no open debtors): listed as imported
  await page.goto('/inkoop');
  const imported = page.getByRole('row').filter({ hasText: 'Geïmporteerd' });
  await expect(imported).toHaveCount(4);
  await imported.first().getByRole('link').click();
  await expect(page).toHaveURL(/\/inkoop\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('purchase-status').getByTestId('imported-badge')).toBeVisible();
});

test('an auditfile without an opening balance asks for a confirmation first', async ({ page }) => {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);
  const upload = async (opening?: [string, number][]) => {
    const file = miniXaf({ year: 2025, opening, txs: [{ date: '2025-02-01', lines: [['4000', 12100], ['1600', -12100]] }] });
    await page.getByLabel('Auditfile (.xaf)').setInputFiles({ name: 'oud.xaf', mimeType: 'application/xml', buffer: Buffer.from(file) });
    await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 30_000 });
  };

  await page.goto('/instellingen/import');
  await page.waitForLoadState('networkidle');
  await upload();
  await expect(page.getByTestId('preview-missing-opening')).toContainText('In deze auditfile staat geen beginbalans.');
  await expect(page.getByTestId('preview-missing-opening')).toContainText('boekjaar 2025');
  const confirm = page.getByTestId('import-confirm');
  const tick = page.getByRole('checkbox', { name: 'Aan het begin van boekjaar 2025 stond er niets op de balans, of de beginbalans staat als gewone boeking in dit bestand.' });
  await expect(confirm).toBeDisabled();
  await tick.check();
  await expect(confirm).toBeEnabled();

  // Another file starts without the tick, and one with an opening balance does not ask.
  await page.getByRole('button', { name: 'Ander bestand kiezen' }).click();
  await upload([['1300', 2000], ['0500', -2000]]);
  await expect(page.getByTestId('preview-missing-opening')).toHaveCount(0);
  await expect(tick).toHaveCount(0);
  // It leaves out an account that is used in the year: a warning, which blocks nothing (B248).
  await expect(page.getByTestId('preview-warnings')).toContainText('De beginbalans in dit bestand noemt geen saldo voor: 1600 Crediteuren.');
  await expect(confirm).toBeEnabled();
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoSidewaysScroll(page);
  await page.setViewportSize(size);
  await page.getByRole('button', { name: 'Ander bestand kiezen' }).click();
  await upload();
  await expect(tick).not.toBeChecked();
  await expect(confirm).toBeDisabled();

  await tick.check();
  await confirm.click();
  await page.getByRole('button', { name: 'Ja, importeren' }).click();
  await expect(page.getByTestId('import-result')).toContainText('Import voltooid: boekjaar 2025', { timeout: 60_000 });
  await expect(page.getByTestId('import-result')).toContainText('dan zijn alle saldi op de balans op nul begonnen');
});

test('the page Periodes after an import from 15 February up to and including 30 November', async ({ page }) => {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);

  await page.goto('/instellingen/import');
  await page.waitForLoadState('networkidle');
  const file = miniXaf({ startDate: '2025-02-15', endDate: '2025-11-30', opening: [['1300', 2000], ['0500', -2000]], vat: true, txs: [{ date: '2025-10-10', lines: [['1300', 12100], ['8000', -10000, undefined, 'BTW1'], ['1500', -2100]] }, { date: '2025-10-11', lines: [['1300', 30000], ['8000', -30000, undefined, 'BTW2']] }] });
  await page.getByLabel('Auditfile (.xaf)').setInputFiles({ name: 'deel.xaf', mimeType: 'application/xml', buffer: Buffer.from(file) });
  await expect(page.getByTestId('import-preview')).toContainText('Kwartaal 4 van 2025 sluit je af in Daelder, met de cijfers van de dagen tot en met 30-11-2025 erbij.', { timeout: 30_000 });
  await page.getByTestId('import-confirm').click();
  await page.getByRole('button', { name: 'Ja, importeren' }).click();
  await expect(page.getByTestId('import-result')).toContainText('Import voltooid: boekjaar 2025', { timeout: 60_000 });

  // A purchase with EUR 210.00 input VAT from before the import, as an administration can have from before the database refused it.
  const [owner] = await ownerQuery<{ administrationId: string; userId: string }>('select m.administration_id as "administrationId", m.user_id as "userId" from memberships m join administrations a on a.id = m.administration_id where a.name = $1', [administration]);
  await insertEarly(owner!, { date: '2025-01-10', lines: [['4900', 100000], ['1400', 21000, 'input'], ['0520', -121000]] });

  await page.goto('/rapporten/periodes?jaar=2025');
  await expect(page.getByTestId('own-vat-1')).toContainText('In dit kwartaal staat 1 boeking van jezelf met btw, per saldo EUR 210,00 terug.');
  await expect(page.getByTestId('own-vat-2')).toHaveCount(0);
  await expect(page.getByTestId('year-warnings').getByRole('listitem')).toHaveText([/^Kwartaal 1: In dit kwartaal staat 1 boeking/]);

  // Dealt with: a muted line, and no warning at the year until it is taken back (B266).
  await page.getByLabel('Notitie (mag leeg blijven)').fill('Suppletie gedaan');
  await page.getByRole('button', { name: 'Afgehandeld', exact: true }).click();
  await expect(page.getByTestId('own-vat-handled-1')).toContainText(/Afgehandeld op \d\d-\d\d-\d{4} door .+\. Notitie: Suppletie gedaan$/);
  await expect(page.getByTestId('own-vat-1')).toHaveCount(0);
  await expect(page.getByTestId('year-warnings')).toHaveCount(0);
  await page.getByRole('button', { name: 'Toch niet afgehandeld' }).click();
  await expect(page.getByTestId('own-vat-1')).toBeVisible();
  await expect(page.getByTestId('year-warnings').getByRole('listitem')).toHaveCount(1);

  const imported = page.getByTestId('quarter-3');
  await expect(page.getByTestId('quarter-status-3')).toHaveText('Geïmporteerd');
  await expect(imported).toContainText('Dit kwartaal komt uit de auditfile.');
  await expect(imported).not.toContainText('Uiterste aangiftedatum');
  await expect(page.getByTestId('blockers-3')).toHaveCount(0);
  await expect(page.getByTestId('close-quarter-3')).toHaveCount(0);

  await expect(page.getByTestId('quarter-status-4')).toHaveText('Open');
  await expect(page.getByTestId('outside-return-4')).toContainText('De dagen tot en met 30-11-2025 komen uit de auditfile. Hun cijfers tellen mee in deze aangifte.');
  await expect(page.getByTestId('quarter-payable-4')).toHaveText('EUR 21,00');
  await expect(page.getByTestId('year-status')).toContainText('Het jaar sluit pas als kwartaal 4 is afgesloten.');

  // The figures of the auditfile are filled in and can be changed; the total follows (B268).
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByTestId('close-quarter-4').click();
  const dialog = page.getByRole('alertdialog');
  const confirm = page.getByRole('button', { name: 'Ja, kwartaal afsluiten' });
  await expect(dialog).toContainText('Vergelijk ze met het btw-overzicht van je vorige pakket over die dagen');
  await expect(dialog.getByLabel('Rubriek 1a, omzet')).toHaveValue('100,00');
  await expect(dialog.getByLabel('Rubriek 1a, btw')).toHaveValue('21,00');
  await expect(dialog.getByLabel('Rubriek 3b, omzet')).toHaveValue('300,00');
  await expect(dialog.getByLabel('Rubriek 3b, btw')).toHaveCount(0);
  expect(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  await dialog.getByLabel('Rubriek 5b, btw').fill('geen');
  await expect(page.getByTestId('prior-total-4')).toContainText('Vul in elk vak een geldig bedrag in');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Rubriek 5b, btw').fill('50,00');
  await expect(page.getByTestId('prior-total-4')).toHaveText('Aangifte over het hele kwartaal: EUR 29,00 terug te vragen.');
  // The figures above the form follow what is typed.
  await expect(page.getByTestId('quarter-payable-4')).toHaveText('EUR 29,00');
  await expect(dialog).toContainText('EUR 50,00 voorbelasting');
  await dialog.getByLabel('Rubriek 5b, btw').fill('1,00');
  await expect(page.getByTestId('prior-total-4')).toHaveText('Aangifte over het hele kwartaal: EUR 20,00 te betalen.');
  await page.setViewportSize({ width: 1280, height: 800 });
  await confirm.click();
  await expect(page.getByTestId('quarter-status-4')).toHaveText('Btw afgesloten');
  await expect(page.getByTestId('outside-return-4')).toContainText('De cijfers tot en met 30-11-2025 komen uit je vorige pakket en zitten in deze aangifte.');
  await expect(page.getByTestId('quarter-prior-4')).toHaveText('EUR 20,00');
  await expect(page.getByTestId('year-quarters-to-close')).toHaveCount(0);
  await expect(page.getByTestId('quarter-payable-4')).toHaveText('EUR 20,00');

  // The VAT report has the imported part apart, and says that the return has other figures for it.
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByTestId('year-status').getByRole('button', { name: /afsluiten/ }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Kwartaal 1: In dit kwartaal staat 1 boeking van jezelf met btw');
  await expect(page.getByRole('alertdialog')).not.toContainText('niet meer worden heropend');
  await page.getByRole('button', { name: 'Annuleren' }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/rapporten/btw?jaar=2025&kwartaal=4');
  await expect(page.getByTestId('vat-notices')).toContainText('Op de ICP-lijst staan ook de regels uit de auditfile.');
  await expect(page.getByTestId('rubric-row-1a')).toContainText('EUR 21,00');
  await expect(page.getByTestId('rubric-imported-1a').getByRole('cell')).toHaveText(['', 'Waarvan uit de auditfile', 'EUR 100,00', 'EUR 21,00']);
  await expect(page.getByTestId('rubric-imported-5b')).toHaveCount(0);
  await expect(page.getByTestId('vat-imported')).toContainText('Van dit totaal komt EUR 21,00 te betalen uit de auditfile. De dagen van 01-10-2025 tot en met 30-11-2025 tellen mee in de aangifte over kwartaal 4 van 2025.');
  await expect(page.getByTestId('rubric-prior-5b').getByRole('cell')).toHaveText(['', 'In de aangifte uit je vorige pakket', '', 'EUR 1,00']);
  await expect(page.getByTestId('vat-prior')).toContainText('EUR 20,00 te betalen in plaats van EUR 21,00 te betalen');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await page.goto('/rapporten/btw?jaar=2026&kwartaal=1');
  await expect(page.getByTestId('vat-imported')).toHaveCount(0);
  await page.goto('/rapporten/periodes?jaar=2024');
  await expect(page.getByTestId('quarter-status-4')).toHaveText('Voor de start');
});

test('after an import up to and including 30 November: bank transactions and dates from before the start', async ({ page }) => {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);

  // Read before the import: a bank file that comes after it leaves those days out.
  await page.goto('/bank');
  const csv = ingCsv('NL61TEST0009999999', [{ date: '2025-11-20', amountCents: -1000, name: 'Oude Hosting' }, { date: '2025-12-20', amountCents: -2000, name: 'Nieuwe Hosting' }]);
  await page.getByTestId('import-input').setInputFiles({ name: 'ing.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByTestId('count-new')).toHaveText('2', { timeout: 20_000 });
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('tx-row')).toHaveCount(2);
  await expect(page.getByRole('tab', { name: 'Van voor de start' })).toHaveCount(0);

  await page.goto('/instellingen/import');
  await page.waitForLoadState('networkidle');
  const file = miniXaf({ startDate: '2025-02-15', endDate: '2025-11-30', opening: [['1300', 2000], ['0500', -2000]], txs: [{ date: '2025-10-10', lines: [['4000', 12100], ['1600', -12100]] }] });
  await page.getByLabel('Auditfile (.xaf)').setInputFiles({ name: 'deel.xaf', mimeType: 'application/xml', buffer: Buffer.from(file) });
  await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('import-confirm').click();
  await page.getByRole('button', { name: 'Ja, importeren' }).click();
  await expect(page.getByTestId('import-result')).toContainText('Import voltooid: boekjaar 2025', { timeout: 60_000 });

  // The one from before the start is not to be processed, and is in a list of its own (B271).
  await page.goto('/bank');
  await expect(page.getByTestId('unprocessed-count')).toHaveText('1 onverwerkt');
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  await expect(page.getByTestId('tx-row')).toContainText('Nieuwe Hosting');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('tab', { name: 'Van voor de start' }).click();
  await expect(page.getByTestId('tx-row')).toHaveCount(1);
  await expect(page.getByTestId('tx-row')).toContainText('Oude Hosting');
  await expect(page.getByTestId('tx-before-start')).toContainText('Ze zit al in je vorige pakket of in je beginbalans.');
  await expect(page.getByRole('button', { name: /Direct boeken/ })).toHaveCount(0);
  await expect(page.getByTestId('no-suggestions')).toHaveCount(0);

  // A date in the imported period says so while it is typed (B267).
  await page.goto('/memoriaal/nieuw');
  await page.getByLabel('Datum', { exact: true }).fill('2025-11-20');
  await expect(page.getByTestId('imported-date')).toHaveText('Deze datum ligt in de periode die uit je vorige pakket komt, tot en met 30-11-2025. Met deze datum kan de boeking niet definitief worden. Kies een datum vanaf 01-12-2025.');
  await page.getByLabel('Datum', { exact: true }).fill('2025-12-20');
  await expect(page.getByTestId('imported-date')).toHaveCount(0);
});
