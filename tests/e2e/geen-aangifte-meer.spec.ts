import { randomUUID } from 'node:crypto';
import { ingCsv } from '../helpers/bank';
import { draftInvoice, prepareInvoicing } from './bookkeeping';
import { addVirtualAuthenticator, createUserWithAdministration, ownerQuery, registerAndSignIn } from './helpers';
import { shot } from './mail/helpers';
import { type Page, expect, test } from './test';

// An administration with VAT returns per quarter that files none any more from a day on (B270): the setting, Periodes,
// the dashboard, and the notice in every form with a date. Only invented data.

const DAY = 'Geen btw-aangifte meer vanaf';
const nl = (iso: string) => iso.split('-').reverse().join('-');
const quarterStart = (year: number, quarter: number) => `${year}-${String(quarter * 3 - 2).padStart(2, '0')}-01`;
const notice = (page: Page) => page.getByTestId('without-vat-notice');
const noticeText = (from: string) => `Vanaf ${nl(from)} doe je geen btw-aangifte meer. Met deze datum boek je zonder btw.`;

async function signUp(page: Page, start: string): Promise<string> {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);
  await page.goto('/instellingen');
  await page.getByLabel('Start van de boekhouding').fill(start);
  await saveSettings(page, 'Bedrijfsgegevens opgeslagen.');
  return administration;
}

async function saveSettings(page: Page, message: string) {
  await page.getByRole('button', { name: 'Bedrijfsgegevens opslaan' }).click();
  await expect(page.getByTestId('form-success').or(page.getByTestId('form-error')).first()).toContainText(message, { timeout: 20_000 });
}

test('from the day on, a quarter has no return, no amount and no date to file by', async ({ page }) => {
  test.setTimeout(120_000);
  // The quarter of today is the first without a return, and the one before it still has to be closed.
  const now = (await ownerQuery<{ d: string }>(`select (now() at time zone 'Europe/Amsterdam')::date::text as d`))[0]!.d;
  const [year, month] = [Number(now.slice(0, 4)), Number(now.slice(5, 7))];
  const quarter = Math.ceil(month / 3);
  const from = quarterStart(year, quarter);
  const before = quarter === 1 ? { year: year - 1, quarter: 4 } : { year, quarter: quarter - 1 };
  await signUp(page, quarterStart(before.year, before.quarter));
  await page.goto('/');
  await expect(page.getByTestId('card-vat')).toBeVisible();

  await page.goto('/instellingen');
  await page.getByLabel(DAY).fill(`${from.slice(0, 8)}02`);
  await saveSettings(page, 'eerste dag van een kwartaal');
  await page.getByLabel(DAY).fill(from);
  await saveSettings(page, 'Bedrijfsgegevens opgeslagen.');
  // Another reason than the small businesses scheme is possible, so the sentence about it is off until the owner turns it on (B274).
  await expect(page.getByLabel('Vermelding van de KOR, op een factuur zonder btw')).not.toBeChecked();
  await shot(page, 'geen-aangifte-instellingen');
  // Without returns at all there is no such day.
  await page.getByLabel('Btw-aangifte', { exact: true }).selectOption('none');
  await expect(page.getByLabel(DAY)).toHaveCount(0);

  // Private use goes in the last return of the year, which is the one over the quarter before the day (B287).
  await page.goto(`/rapporten/btw?jaar=${before.year}&kwartaal=${before.quarter}`);
  await expect(page.getByTestId('vat-notices')).toContainText('Privégebruik (1d)');
  if (before.quarter < 4) await expect(page.getByTestId('vat-notices')).toContainText(`want vanaf ${nl(from)} doe je geen btw-aangifte meer.`);
  await page.goto(`/rapporten/btw?jaar=${year}&kwartaal=${quarter}`);
  await expect(page.getByTestId('vat-notices')).toContainText(`Vanaf ${nl(from)} doe je geen btw-aangifte meer.`);
  await expect(page.getByTestId('vat-notices')).not.toContainText('Privégebruik');

  await page.goto('/');
  await expect(page.getByTestId('dashboard')).toBeVisible();
  await expect(page.getByTestId('card-vat')).toHaveCount(0);
  await expect(page.getByTestId('no-vat-return')).toContainText(`Vanaf ${nl(from)} doe je geen btw-aangifte meer.`);
  await expect(page.getByTestId('vat-previous-open')).toContainText(`Kwartaal ${before.quarter} ${before.year} is nog niet afgesloten`);
  await shot(page, 'geen-aangifte-dashboard');

  await page.goto(`/rapporten/periodes?jaar=${year}`);
  const section = page.getByTestId(`quarter-${quarter}`);
  await expect(page.getByTestId(`quarter-status-${quarter}`)).toHaveText('Geen aangifte');
  await expect(section).toContainText(`Vanaf ${nl(from)} doe je geen btw-aangifte meer.`);
  await expect(section).not.toContainText('Uiterste aangiftedatum');
  await expect(section.getByRole('button')).toHaveCount(0);
  await shot(page, 'geen-aangifte-periodes');

  // The last quarter with a return closes as ever.
  await page.goto(`/rapporten/periodes?jaar=${before.year}`);
  await page.getByTestId(`close-quarter-${before.quarter}`).click();
  await page.getByRole('button', { name: 'Ja, kwartaal afsluiten' }).click();
  await expect(page.getByTestId(`quarter-status-${before.quarter}`)).toHaveText('Btw afgesloten', { timeout: 20_000 });
  await page.goto('/');
  await expect(page.getByTestId('dashboard')).toBeVisible();
  await expect(page.getByTestId('vat-previous-open')).toHaveCount(0);

  // No return follows, so a small correction on it takes a supplement too, without a last day.
  const last = `Q${before.quarter} ${before.year}`;
  const why = 'Je doet geen btw-aangifte meer, dus deze correctie gaat met een suppletie, ook als het om EUR 1.000 of minder gaat.';
  await page.goto('/memoriaal/nieuw');
  await page.getByLabel('Datum', { exact: true }).fill(quarterStart(before.year, before.quarter));
  await page.getByLabel('Omschrijving', { exact: true }).fill('Btw vergeten');
  await page.getByLabel('Rekening regel 1').selectOption({ label: '0510 - Privéstortingen' });
  await page.getByLabel('Debet regel 1').fill('21,00');
  await page.getByLabel('Rekening regel 2').selectOption({ label: '1500 - Te betalen btw' });
  await page.getByLabel('Btw-code regel 2').selectOption({ label: 'V21 - Verkoop 21%' });
  await page.getByLabel('Credit regel 2').fill('21,00');
  await page.getByLabel('Verbetert de btw-aangifte over').selectOption(last);
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await expect(page.getByTestId('entry-posted')).toBeVisible({ timeout: 20_000 });
  await page.goto('/');
  await expect(page.getByTestId(`vat-correction-${before.year}-${before.quarter}`)).toContainText(why);
  await page.goto(`/rapporten/periodes?jaar=${before.year}`);
  await expect(page.getByTestId(`open-corrections-${before.quarter}`)).toContainText(`Suppletie nodig. ${why}`);
  await page.getByTestId(`make-supplement-${before.quarter}`).click();
  const form = page.getByTestId(`supplement-form-${before.quarter}`);
  await expect(form).toBeVisible();
  await expect(form.getByTestId('supplement-due')).toHaveCount(0);
  await expect(form).not.toContainText('acht weken');
  await shot(page, 'geen-aangifte-suppletie');
  await form.getByLabel('Aangifte ingediend op').fill(now);
  await form.getByRole('button', { name: 'Vastleggen' }).click();
  await expect(form.getByTestId(`close-supplement-${before.quarter}`)).toBeEnabled({ timeout: 20_000 });
  await page.getByTestId(`close-supplement-${before.quarter}`).click();
  await page.getByTestId(`close-supplement-confirm-${before.quarter}`).getByRole('button', { name: /^Ja/ }).click();
  await expect(page.getByTestId(`open-corrections-${before.quarter}`)).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByTestId(`supplement-${before.quarter}-1`)).toContainText('nog niet ingediend');
  await expect(page.getByTestId(`supplement-${before.quarter}-1`)).not.toContainText('uiterlijk');
});

test('a purchase after the day takes its VAT into the costs, and each form says so', async ({ page }) => {
  test.setTimeout(120_000);
  // The mocked extraction gives an invoice of 2 March 2026, EUR 100,00 + EUR 21,00.
  const from = '2026-01-01';
  const administration = await signUp(page, from);
  await page.getByLabel(DAY).fill(from);
  await saveSettings(page, 'Bedrijfsgegevens opgeslagen.');

  const pdf = Buffer.from(`%PDF-1.4\n% e2e ${randomUUID()}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`, 'latin1');
  await page.goto('/inkoop');
  await page.getByTestId('upload-input').setInputFiles({ name: 'bon.pdf', mimeType: 'application/pdf', buffer: pdf });
  await expect(page).toHaveURL(/\/inkoop\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  await expect(page.getByLabel('Factuurdatum')).toHaveValue('2026-03-02');
  await expect(notice(page)).toHaveText(noticeText(from));
  await expect(page.getByTestId('total-total')).toHaveText('EUR 121,00');
  await expect(page.getByTestId('total-vat')).toHaveText('EUR 0,00');
  await shot(page, 'geen-aangifte-inkoop');
  // Only the codes without VAT can be chosen for this date.
  const purchaseCodes = page.getByLabel('Btw-code regel 1').locator('option');
  await expect(purchaseCodes.filter({ hasText: 'IGEEN' })).toHaveCount(1);
  await expect(purchaseCodes.filter({ hasText: 'I21' })).toHaveCount(0);
  // The notice follows the date as it is typed, and so do the lines of the proposal.
  await page.getByLabel('Factuurdatum').fill('2025-12-31');
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByTestId('total-vat')).toHaveText('EUR 21,00', { timeout: 20_000 });
  await expect(page.getByTestId('total-total')).toHaveText('EUR 121,00');
  await page.getByLabel('Factuurdatum').fill('2026-03-02');
  await expect(page.getByTestId('total-vat')).toHaveText('EUR 0,00', { timeout: 20_000 });
  await page.getByLabel('Kostenrekening regel 1').selectOption({ label: '4220 Hosting en domeinen' });
  await page.getByRole('button', { name: 'Boeken', exact: true }).click();
  const lines = page.getByTestId('journal-entry').getByTestId('journal-line');
  await expect(lines).toHaveCount(2, { timeout: 20_000 });
  await expect(lines.filter({ hasText: 'Hosting en domeinen' })).toContainText('EUR 121,00');

  // A sales invoice: a VAT code is refused, with the reason.
  await prepareInvoicing(page);
  // Made with a date of before the day, and then moved over it: the line keeps its code.
  await draftInvoice(page, '2025-12-31');
  await expect(notice(page)).toHaveCount(0);
  await page.getByLabel('Factuurdatum').fill('2026-03-10');
  await expect(notice(page)).toHaveText(noticeText(from));
  await shot(page, 'geen-aangifte-verkoop');
  // The code the line has stays, marked; the others with VAT are not offered.
  const salesCodes = page.getByLabel('Btw-code regel 1').locator('option');
  await expect(salesCodes.filter({ hasText: 'V21' })).toContainText('(niet op deze datum)');
  await expect(salesCodes.filter({ hasText: 'VGEEN' })).toHaveCount(1);
  await expect(salesCodes.filter({ hasText: 'V9' })).toHaveCount(0);
  // For a supply of before the day the draft says why it cannot become final.
  await page.getByLabel('Leverdatum').fill('2025-12-20');
  await expect(notice(page)).toContainText(`De leverdatum ligt voor ${nl(from)}`);
  await page.getByLabel('Leverdatum').fill('');
  await expect(notice(page)).toHaveText(noticeText(from));
  // On a phone nothing scrolls sideways.
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await shot(page, 'geen-aangifte-verkoop-telefoon');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: 'Definitief maken' }).click();
  await page.getByRole('button', { name: 'Ja, definitief maken' }).click();
  await expect(page.getByTestId('form-error').first()).toContainText('doe je geen btw-aangifte meer', { timeout: 20_000 });

  await page.goto('/memoriaal/nieuw');
  await page.getByLabel('Datum', { exact: true }).fill('2026-03-10');
  await expect(notice(page)).toHaveText(noticeText(from));
  await page.getByLabel('Datum', { exact: true }).fill('2025-12-31');
  await expect(notice(page)).toHaveCount(0);

  await page.goto('/bank');
  const csv = ingCsv('NL61TEST0009999981', [{ date: '2026-03-12', amountCents: -1210, name: 'Cloudhost Noord B.V.', iban: 'NL02TEST0000000055' }]);
  await page.getByTestId('import-input').setInputFiles({ name: 'ing.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByTestId('count-new')).toHaveText('1', { timeout: 20_000 });
  await page.goto('/bank/verwerken');
  await expect(page.getByTestId('no-suggestions')).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press('d');
  await expect(page.getByRole('combobox', { name: 'Grootboekrekening' })).toBeFocused();
  await expect(notice(page)).toHaveText(noticeText(from));
  await shot(page, 'geen-aangifte-bank');

  const [vat] = await ownerQuery<{ n: number }>(
    `select count(*)::int as n from journal_lines l join administrations a on a.id = l.administration_id where a.name = $1 and l.vat_rubric is not null`, [administration]);
  expect(vat!.n).toBe(0);
});
