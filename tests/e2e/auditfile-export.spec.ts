import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pdfBytes } from '../helpers/purchases';
import { readZip } from '../helpers/zip';
import { expect, test } from './test';
import { expectNoSidewaysScroll } from './access';
import { bookInvoice, prepareInvoicing } from './bookkeeping';
import { addVirtualAuthenticator, createUserWithAdministration, ownerQuery, registerAndSignIn } from './helpers';

// The auditfile of last year, which is not closed, on a throwaway administration with one booked invoice.

const YEAR = new Date().getFullYear() - 1;

test('the auditfile of a year downloads, with the notice that the year is not closed', async ({ page }) => {
  test.setTimeout(90_000);
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);
  await prepareInvoicing(page);
  await bookInvoice(page, `${YEAR}-02-15`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/rapporten/export');
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Auditfile (XAF 4.0)' })).toBeVisible();
  const select = page.locator('#export-audit-year');
  await expect(select).toHaveValue(String(YEAR));
  // A year that has not started is not offered
  await expect(select.locator(`option[value="${YEAR + 2}"]`)).toHaveCount(0);
  await select.selectOption(String(YEAR));

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Auditfile downloaden' }).click()]);
  expect(download.suggestedFilename()).toBe(`DAEL${YEAR}.XAF`);
  const xml = (await readFile(await download.path(), 'utf8')).replace(/^\uFEFF/, '');
  expect(xml.startsWith('<?xml ')).toBe(true);
  expect(xml).toMatch(/<softwareDesc>Daelder<\/softwareDesc>/);
  expect(xml).toMatch(new RegExp(`<fiscalYear>${YEAR}</fiscalYear>`));

  await expect(page.getByTestId('form-success')).toHaveText(`DAEL${YEAR}.XAF wordt gedownload.`);
  await expect(page.getByTestId('export-notices')).toContainText(`${YEAR} is nog niet afgesloten.`);
  await expectNoSidewaysScroll(page);
});

test('a damaged file is named with the export of all documents, and the zip has the others', async ({ page }) => {
  const { administration, registrationPath } = createUserWithAdministration();
  await addVirtualAuthenticator(page);
  await registerAndSignIn(page, registrationPath, administration);
  for (const name of ['heel.pdf', 'kapot.pdf']) {
    await page.goto('/inkoop');
    await page.getByTestId('upload-input').setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes()) });
    await expect(page).toHaveURL(/\/inkoop\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  }
  const stored = await ownerQuery<{ key: string }>('select d.storage_key as key from documents d join administrations a on a.id = d.administration_id where a.name = $1 and d.original_filename = $2', [administration, 'kapot.pdf']);
  expect(stored).toHaveLength(1);
  // In the folder the server stores its files in; only the file this test uploaded. `r+` refuses when it is not there.
  await writeFile(path.join(process.env.STORAGE_DIR ?? './storage', stored[0]!.key), 'half a fi', { flag: 'r+' });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/rapporten/export');
  await page.waitForLoadState('networkidle');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Alle documenten als zip' }).click()]);
  const notices = page.getByTestId('export-notices');
  await expect(notices).toContainText('1 bestand is beschadigd of ontbreekt in de opslag en zit niet in de zip: kapot.pdf');
  await expect(notices).toContainText('De hele lijst staat in niet-in-de-export.txt in de zip.');
  await expectNoSidewaysScroll(page);
  const files = readZip(await readFile(await download.path()));
  expect([...files.keys()].filter((f) => f.startsWith('documenten/'))).toEqual([expect.stringMatching(/heel\.pdf$/)]);
  expect(files.get('niet-in-de-export.txt')!.toString('utf8')).toContain('kapot.pdf');
});
