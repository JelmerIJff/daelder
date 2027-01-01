import { type Page, expect, test } from './test';
import { addVirtualAuthenticator, createUserWithAdministration } from './helpers';
import { shot } from './mail/helpers';

const YEAR = new Date().getFullYear();
const korNote = (page: Page) => page.getByLabel('Vermelding van de KOR, op een factuur zonder btw');
const NAME = 'Naam van je bedrijf of organisatie';

async function openSetup(page: Page, options?: { named: boolean }) {
  const user = createUserWithAdministration(options);
  await addVirtualAuthenticator(page);
  await page.goto(user.registrationPath);
  await page.getByRole('button', { name: /passkey/i }).click();
  await expect(page).toHaveURL(/\/login/, { timeout: 20_000 });
  await page.getByRole('button', { name: /passkey|inloggen/i }).click();
  await expect(page).toHaveURL(/\/start$/, { timeout: 20_000 });
  return user;
}

test('a new owner goes through the first setup once, on one screen', async ({ page }) => {
  const { administration } = await openSetup(page);
  const primary = page.getByRole('button', { name: 'Naar mijn boekhouding' });
  const secondary = page.getByRole('button', { name: 'Opslaan en oude boekhouding importeren' });

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bijna klaar');
  await expect(page.getByLabel(NAME)).toHaveValue(administration);
  await expect(page.getByRole('radio', { name: 'Eenmanszaak' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Ja, per kwartaal' })).toBeChecked();
  for (const label of ['KVK-nummer', 'Btw-id', 'Adres', 'IBAN', 'E-mailadres', 'Startdatum']) await expect(page.getByLabel(label)).toHaveCount(0);
  await expect(page.getByText(/KOR\)|wordt niet ondersteund/)).toHaveCount(0);

  // What cannot be used yet says so only when somebody picks it.
  const note = page.getByTestId('vat-refused');
  await expect(note).toHaveCount(0);
  await page.getByRole('radio', { name: 'Ja, per maand of per jaar' }).check();
  await expect(note).toContainText('alleen per kwartaal');
  await expect(primary).toBeDisabled();
  await expect(secondary).toBeDisabled();
  await page.getByRole('radio', { name: 'Ik gebruik de KOR' }).check();
  await expect(note).toHaveCount(0);
  await expect(page.getByLabel('De KOR geldt vanaf')).toBeVisible();
  await expect(primary).toBeEnabled();
  await page.getByRole('radio', { name: 'Nee', exact: true }).check();
  await expect(note).toHaveCount(0);
  await expect(page.getByLabel('De KOR geldt vanaf')).toHaveCount(0);
  await expect(page.getByText('Deze keuze ligt vast na de eerste boeking.', { exact: false })).toBeVisible();
  await page.getByRole('radio', { name: 'Ja, per kwartaal' }).check();
  await expect(primary).toBeEnabled();

  // The start date is a line until somebody wants another one.
  await expect(page.getByText(`Je boekhouding begint op 1 januari ${YEAR}.`)).toBeVisible();
  await page.getByRole('button', { name: 'Wijzig' }).click();
  const date = page.getByLabel('Startdatum');
  await expect(date).toBeFocused();
  await expect(date).toHaveValue(`${YEAR}-01-01`);
  await date.fill('2025-07-01');
  await primary.click();
  await expect(page.getByTestId('administration-name')).toHaveText(administration, { timeout: 20_000 });

  // The first invoice asks for the company details.
  await page.goto('/contacten/nieuw');
  await page.getByLabel('Bedrijfsnaam').fill('Klant BV');
  await page.getByRole('button', { name: 'Contact aanmaken' }).click();
  await expect(page).toHaveURL(/\/contacten$/);
  await page.goto('/verkoop/nieuw');
  await page.getByLabel('Klant').selectOption({ label: 'Klant BV' });
  await page.getByRole('button', { name: 'Concept maken' }).click();
  await expect(page).toHaveURL(/\/verkoop\/[0-9a-f-]{36}$/);

  const details = page.getByTestId('seller-details');
  await expect(details.getByRole('heading', { name: 'Jouw gegevens op de factuur' })).toBeVisible();
  // A line that is not saved yet stays while the details are saved.
  await page.getByRole('button', { name: 'Regel toevoegen' }).click();
  await page.getByLabel('Omschrijving regel 1').fill('Advieswerk');
  await page.getByLabel('KVK-nummer').fill('1234');
  await page.getByRole('button', { name: 'Gegevens opslaan' }).click();
  await expect(details.getByTestId('form-error')).toContainText('Een KVK-nummer bestaat uit 8 cijfers.');

  const values = {
    'KVK-nummer': '12345678',
    'Btw-id': 'NL123456789B01',
    Adres: 'Teststraat 1',
    Postcode: '1234 AB',
    Plaats: 'Utrecht',
    IBAN: 'NL91ABNA0417164300',
    'E-mailadres': 'info@example.test',
  };
  // Half filled in: saved, and still asked. Enter saves too.
  await page.getByLabel('KVK-nummer').fill(values['KVK-nummer']);
  await page.getByLabel('KVK-nummer').press('Enter');
  await expect(details.getByRole('status')).toContainText('Opgeslagen.');
  for (const [label, value] of Object.entries(values)) await page.getByLabel(label, { exact: true }).fill(value);
  await page.getByRole('button', { name: 'Gegevens opslaan' }).click();
  await expect(details).toHaveCount(0);
  await expect(page.getByLabel('Omschrijving regel 1')).toHaveValue('Advieswerk');
  // With an IBAN there is nothing to warn about.
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await expect(page.getByTestId('confirm-finalize')).toBeVisible();
  await expect(page.getByTestId('confirm-finalize')).not.toContainText('IBAN');

  await page.goto('/instellingen');
  for (const [label, value] of Object.entries(values)) await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
  // The start date can still be corrected there.
  const start = page.getByLabel('Start van de boekhouding');
  await expect(start).toHaveValue('2025-07-01');
  await start.fill('2025-04-01');
  await page.getByRole('button', { name: 'Bedrijfsgegevens opslaan' }).click();
  await expect(page.getByTestId('form-success')).toBeVisible();
  await page.reload();
  await expect(start).toHaveValue('2025-04-01');
  // Every invoice has VAT for a return, so there is nothing to say about an exemption (B274).
  await expect(page.getByLabel('Klantnummer, als de klant er een heeft')).toBeVisible();
  await expect(korNote(page)).toHaveCount(0);

  await page.goto('/start');
  await expect(page).toHaveURL(/\/$/);
  await page.reload();
  await expect(page.getByTestId('administration-name')).toHaveText(administration);
  await expect(page).toHaveURL(/\/$/);
});

test('the setup asks for a missing company name and can continue to the import of an old bookkeeping', async ({ page }) => {
  const { administration } = await openSetup(page, { named: false });
  // Without a name from the script the owner has to enter one here.
  const name = page.getByLabel(NAME);
  await expect(name).toHaveValue('');
  await page.getByRole('button', { name: 'Naar mijn boekhouding' }).click();
  await expect(page.getByTestId('form-error')).toContainText('Vul een naam in.');
  await expect(name).toBeFocused();
  await name.fill(administration);
  await page.getByRole('button', { name: 'Opslaan en oude boekhouding importeren' }).click();
  await expect(page).toHaveURL(/\/instellingen\/import$/, { timeout: 20_000 });
  await expect(page.getByTestId('administration-name')).toHaveText(administration);
});

// The small businesses scheme as an answer on the first setup (B273), with the sentence about it on invoices (B274).

const KOR_NOTE = 'Op deze factuur is de vrijstelling van de kleineondernemersregeling van toepassing (artikel 25 Wet OB).';
const korDay = (page: Page) => page.getByLabel('De KOR geldt vanaf');

test('with the KOR from the start there are no VAT returns, and invoices say so', async ({ page }) => {
  const { administration } = await openSetup(page);
  const kor = page.getByRole('radio', { name: 'Ik gebruik de KOR' });
  await kor.check();
  await expect(korDay(page)).toHaveValue('');
  await expect(korDay(page).locator('option').first()).toHaveText('de start van mijn boekhouding');
  await expect(korDay(page)).toHaveAccessibleDescription(new RegExp(`Je boekt zonder btw.*Op je facturen zet Daelder: "${KOR_NOTE.replace(/[().]/g, '\\$&')}" Uitzetten kan bij Instellingen\\..*omzetgrens van EUR 20\\.000`));
  await expect(kor).toHaveAccessibleDescription(/Je boekt zonder btw/);
  await page.getByRole('button', { name: 'Naar mijn boekhouding' }).click();
  await expect(page.getByTestId('administration-name')).toHaveText(administration, { timeout: 20_000 });

  await page.goto('/instellingen');
  await expect(page.getByLabel('Btw-aangifte', { exact: true })).toHaveValue('none');
  await expect(page.getByLabel('Btw-aangifte', { exact: true }).locator('option:checked')).toHaveText('Geen btw-aangifte');
  await expect(page.getByLabel('Factuurvoettekst', { exact: true })).toHaveValue('');
  await expect(korNote(page)).toBeChecked();
  await expect(korNote(page)).toHaveAccessibleDescription(`Op de factuur staat dan: "${KOR_NOTE}" In de taal van de factuur. Op een factuur met btw staat de zin niet.`);

  await korNote(page).uncheck();
  await page.getByRole('button', { name: 'Factuurinstellingen opslaan' }).click();
  await expect(page.getByText('Factuurinstellingen opgeslagen.')).toBeVisible();
  await page.reload();
  await expect(korNote(page)).toBeVisible();
  await expect(korNote(page)).not.toBeChecked();
});

test('with the KOR from a later day returns stop on that day', async ({ page }) => {
  const { administration } = await openSetup(page);
  await page.getByRole('radio', { name: 'Ik gebruik de KOR' }).check();
  await korDay(page).selectOption({ label: `1 april ${YEAR}` });
  await expect(korDay(page)).toHaveAccessibleDescription(new RegExp(`Tot 1 april ${YEAR} doe je btw-aangifte per kwartaal.*Op je facturen zonder btw zet Daelder: .*Uitzetten kan bij Instellingen`));
  // Books that start on that day have the scheme from their start.
  await page.getByRole('button', { name: 'Wijzig' }).click();
  await page.getByLabel('Startdatum').fill(`${YEAR}-04-01`);
  await expect(korDay(page)).toHaveValue('');
  await expect(korDay(page)).toHaveAccessibleDescription(/Je boekt zonder btw/);
  await page.getByLabel('Startdatum').fill(`${YEAR}-01-01`);
  await korDay(page).selectOption({ label: `1 april ${YEAR}` });
  await page.getByRole('button', { name: 'Naar mijn boekhouding' }).click();
  await expect(page.getByTestId('administration-name')).toHaveText(administration, { timeout: 20_000 });

  await page.goto('/instellingen');
  await expect(page.getByLabel('Btw-aangifte', { exact: true })).toHaveValue('quarter');
  await expect(page.getByLabel('Geen btw-aangifte meer vanaf')).toHaveValue(`${YEAR}-04-01`);
  await expect(page.getByLabel('Factuurvoettekst', { exact: true })).toHaveValue('');
  await expect(korNote(page)).toBeChecked();
  await page.goto(`/rapporten/periodes?jaar=${YEAR}`);
  await expect(page.getByTestId('quarter-status-2')).toHaveText('Geen aangifte');
  await expect(page.getByTestId('quarter-status-1')).not.toHaveText('Geen aangifte');

  // The settings with the day and the checkbox fit a phone.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/instellingen');
  await expect(korNote(page)).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot(page, 'instellingen-kor-telefoon');
});

test('the setup with the KOR chosen does not scroll sideways on a phone', async ({ page }) => {
  await openSetup(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('radio', { name: 'Ik gebruik de KOR' }).check();
  const expectNoSideways = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await expect(korDay(page)).toBeVisible();
  await expectNoSideways();
  await shot(page, 'start-kor-telefoon');
  await korDay(page).selectOption({ label: `1 april ${YEAR}` });
  await expectNoSideways();
  await shot(page, 'start-kor-later-telefoon');
});
