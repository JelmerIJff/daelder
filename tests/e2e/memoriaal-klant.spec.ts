import { and, eq } from 'drizzle-orm';
import { ownerDb } from '../../src/db/admin';
import { insertJournalEntry } from '../../src/db/journal-store';
import { manualEntries } from '../../src/db/schema/public';
import type { ManualEntryLine } from '../../src/services/manual-entries';
import { createEuCustomer } from './bookkeeping';
import { addVirtualAuthenticator, createUserWithAdministration, ownerQuery, registerAndSignIn } from './helpers';
import { shot } from './mail/helpers';
import { expect, test } from './test';

// A memoriaal with a VAT code that asks for the VAT id of the customer: the form asks for the customer, and the ICP list
// shows them. Only invented data.

const YEAR = new Date().getFullYear() - 1;

test('a memoriaal for a service to another EU country names the customer, who is on the ICP list', async ({ page }) => {
  test.setTimeout(90_000);
  const user = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, user.registrationPath, user.administration);
  await createEuCustomer(page);

  await page.goto('/memoriaal/nieuw');
  await page.getByLabel('Datum', { exact: true }).fill(`${YEAR}-05-10`);
  await page.getByLabel('Omschrijving', { exact: true }).fill('Dienst naar Duitsland');
  await page.getByLabel('Rekening regel 1').selectOption({ label: '0510 - Privéstortingen' });
  await page.getByLabel('Debet regel 1').fill('125,00');
  await page.getByLabel('Rekening regel 2').selectOption({ label: '8000 - Omzet' });
  await page.getByLabel('Credit regel 2').fill('125,00');
  const [code, customer] = [page.getByLabel('Btw-code regel 2'), page.getByLabel('Klant regel 2')];

  // Only such a code asks for a customer, in the place of the document.
  await code.selectOption({ label: 'V21 - Verkoop 21%' });
  await expect(customer).toHaveCount(0);
  await expect(page.getByLabel('Verwijzing regel 2')).toBeVisible();
  await code.selectOption({ label: 'VEUD - Verkoop diensten EU, btw verlegd' });
  await expect(page.getByLabel('Verwijzing regel 2')).toHaveCount(0);
  await expect(page.getByText('Klant verplicht bij deze btw-code')).toBeVisible();

  // Without one the draft is kept, and the refusal says which line.
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await expect(page).toHaveURL(/\/memoriaal\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  await expect(page.getByTestId('form-error')).toContainText('Regel 2: Btw-code VEUD vraagt het btw-id van de klant. Kies bij deze regel de klant.');
  await shot(page, 'memoriaal-klant');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot(page, 'memoriaal-klant-telefoon');
  await page.setViewportSize({ width: 1280, height: 720 });

  // With another code the customer is gone again, so that it is never sent along unseen.
  const kunde = await customer.locator('option', { hasText: 'Kunde GmbH' }).getAttribute('value');
  await customer.selectOption(kunde);
  await code.selectOption({ label: 'V21 - Verkoop 21%' });
  await code.selectOption({ label: 'VEUD - Verkoop diensten EU, btw verlegd' });
  await expect(customer).toHaveValue('');
  await customer.selectOption(kunde);
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await expect(page.getByTestId('entry-posted')).toBeVisible({ timeout: 20_000 });
  await page.reload();
  await expect(customer.locator('option:checked')).toContainText('Kunde GmbH');
  await expect(customer).toBeDisabled();

  await page.goto(`/rapporten/btw?jaar=${YEAR}&kwartaal=2`);
  await expect(page.getByRole('row', { name: /DE123456789/ })).toContainText('EUR 125,00');
});

/** Posts a draft as it was before a line named its customer: without one. */
async function postWithoutCustomer(administration: string, id: string) {
  const [adm] = await ownerQuery<{ id: string }>('select id from administrations where name = $1', [administration]);
  const { db, close } = ownerDb(process.env.DATABASE_OWNER_URL!);
  try {
    await db.transaction(async (tx) => {
      const mine = and(eq(manualEntries.administrationId, adm!.id), eq(manualEntries.id, id));
      const [draft] = await tx.select().from(manualEntries).where(mine);
      await insertJournalEntry(tx, adm!.id, {
        date: draft!.date, description: draft!.description, sourceType: 'manual', manualEntryId: id, createdVia: 'ui',
        lines: (draft!.lines as ManualEntryLine[]).map((l) => ({ ...l, ...(l.vatCodeId ? { vatRubric: '3b' as const, vatComponent: 'base' as const } : {}) })),
      });
      await tx.update(manualEntries).set({ status: 'posted', postedAt: new Date() }).where(mine);
    });
  } finally {
    await close();
  }
}

test('a customer whose VAT id is of another country: the form says so before the entry is final (B234, B263)', async ({ page }) => {
  const user = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, user.registrationPath, user.administration);
  await createEuCustomer(page);
  await ownerQuery("update contacts set vat_id = 'FR12345678901' where administration_id = (select id from administrations where name = $1) and company_name = 'Kunde GmbH'", [user.administration]);

  await page.goto('/memoriaal/nieuw');
  await page.getByLabel('Datum', { exact: true }).fill(`${YEAR}-05-10`);
  await page.getByLabel('Omschrijving', { exact: true }).fill('Dienst naar Duitsland');
  await page.getByLabel('Rekening regel 1').selectOption({ label: '0510 - Privéstortingen' });
  await page.getByLabel('Debet regel 1').fill('125,00');
  await page.getByLabel('Rekening regel 2').selectOption({ label: '8000 - Omzet' });
  await page.getByLabel('Credit regel 2').fill('125,00');
  const notice = page.getByTestId('icp-vat-id-notice');
  await page.getByLabel('Btw-code regel 2').selectOption({ label: 'VEUD - Verkoop diensten EU, btw verlegd' });
  await expect(notice).toHaveCount(0);
  const customer = page.getByLabel('Klant regel 2');
  await customer.selectOption(await customer.locator('option', { hasText: 'Kunde GmbH' }).getAttribute('value'));
  await expect(notice).toHaveText('Regel 2: Het btw-id van de klant begint met FR, maar de klant zit in Duitsland. In de ICP-opgave komt het btw-id FR12345678901. Controleer of dat klopt.');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: 'Concept opslaan' }).click();
  await expect(page).toHaveURL(/\/memoriaal\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  // Once, also now that the saved draft has the same warning.
  await expect(page.getByText('begint met FR')).toHaveCount(1);
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await expect(page.getByTestId('entry-posted')).toBeVisible({ timeout: 20_000 });
  await expect(notice).toHaveCount(0);
});

test('an entry without its customer is reversed and booked again with one, and a final entry can be copied (B272)', async ({ page }) => {
  test.setTimeout(90_000);
  const user = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, user.registrationPath, user.administration);
  await createEuCustomer(page);

  await page.goto('/memoriaal/nieuw');
  await page.getByLabel('Datum', { exact: true }).fill(`${YEAR}-05-10`);
  await page.getByLabel('Omschrijving', { exact: true }).fill('Dienst naar Duitsland');
  await page.getByLabel('Rekening regel 1').selectOption({ label: '0510 - Privéstortingen' });
  await page.getByLabel('Debet regel 1').fill('125,00');
  await page.getByLabel('Rekening regel 2').selectOption({ label: '8000 - Omzet' });
  await page.getByLabel('Credit regel 2').fill('125,00');
  await page.getByLabel('Btw-code regel 2').selectOption({ label: 'VEUD - Verkoop diensten EU, btw verlegd' });
  await page.getByRole('button', { name: 'Concept opslaan' }).click();
  await expect(page).toHaveURL(/\/memoriaal\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  const original = page.url();
  await postWithoutCustomer(user.administration, original.split('/').pop()!);
  await page.reload();
  await expect(page.getByTestId('entry-posted')).toBeVisible();
  const customer = page.getByLabel('Klant regel 2');
  await expect(customer.locator('option:checked')).toHaveText('Zonder klant');

  await page.getByRole('button', { name: 'Tegenboeken', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Kopieer naar nieuw concept' })).toHaveCount(0);
  await shot(page, 'memoriaal-opnieuw');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot(page, 'memoriaal-opnieuw-telefoon');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: 'Tegenboeken en opnieuw boeken' }).click();

  // The copy is a draft of its own, filled in and open for changes.
  await expect(page.getByRole('heading', { name: 'Memoriaalboeking (concept)' })).toBeVisible({ timeout: 20_000 });
  expect(page.url()).not.toBe(original);
  await expect(page.getByLabel('Datum', { exact: true })).toHaveValue(`${YEAR}-05-10`);
  await expect(page.getByLabel('Omschrijving', { exact: true })).toHaveValue('Dienst naar Duitsland');
  await expect(page.getByLabel('Debet regel 1')).toHaveValue('125,00');
  await expect(page.getByLabel('Credit regel 2')).toHaveValue('125,00');
  await expect(customer).toBeEnabled();
  await customer.selectOption(await customer.locator('option', { hasText: 'Kunde GmbH' }).getAttribute('value'));
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await expect(page.getByTestId('entry-posted')).toBeVisible({ timeout: 20_000 });
  const again = page.url();

  await page.goto(`/rapporten/btw?jaar=${YEAR}&kwartaal=2`);
  await expect(page.getByRole('row', { name: /DE123456789/ })).toContainText('EUR 125,00');

  // The original is reversed and can still be copied; the new entry too, and it stays as it is.
  await page.goto(original);
  await expect(page.getByTestId('entry-reversed')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Kopieer naar nieuw concept' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tegenboeken', exact: true })).toHaveCount(0);
  await page.goto(again);
  await page.getByRole('button', { name: 'Kopieer naar nieuw concept' }).click();
  await expect(page.getByRole('heading', { name: 'Memoriaalboeking (concept)' })).toBeVisible({ timeout: 20_000 });
  await expect(customer.locator('option:checked')).toContainText('Kunde GmbH');
  await page.goto(again);
  await expect(page.getByTestId('entry-posted')).toBeVisible();
  await expect(page.getByTestId('entry-reversed')).toHaveCount(0);
});
