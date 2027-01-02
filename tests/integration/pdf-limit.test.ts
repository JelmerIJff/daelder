import { type Browser } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import { closePdfBrowser, renderPdf } from '../../src/lib/pdf/render';

afterAll(closePdfBrowser);

const start = async (html: string, limitMs?: number) => Buffer.from(await renderPdf(html, limitMs)).subarray(0, 4).toString('latin1');

describe('the time limit on making a pdf', () => {
  it('refuses with a text for the user, and the next pdf is made', async () => {
    expect(await start('<p>Eerst</p>')).toBe('%PDF');
    await expect(renderPdf('<p>Te laat</p>', 1)).rejects.toMatchObject({ code: 'rate_limited', message: 'Het maken van de pdf duurde te lang en is gestopt. Probeer het over een paar minuten opnieuw.' });
    expect(await start('<p>Daarna</p>')).toBe('%PDF');
    // The browser that was stopped is closed by now; that leaves the new one alone.
    await new Promise((r) => setTimeout(r, 500));
    expect(await start('<p>Nog een</p>')).toBe('%PDF');
  });

  it('stops a page that keeps the browser busy without end, and the next pdf is made', async () => {
    // One block of tens of thousands of pages: Chromium is still laying it out after three minutes.
    const endless = '<div style="height: 30000000px">Eindeloos</div>';
    expect(await start('<p>Eerst</p>')).toBe('%PDF');
    const stuck = await (globalThis as unknown as { __daelderBrowser: Promise<Browser> }).__daelderBrowser;
    const from = performance.now();
    await expect(renderPdf(endless, 1500)).rejects.toMatchObject({ code: 'rate_limited', message: 'Het maken van de pdf duurde te lang en is gestopt. Probeer het over een paar minuten opnieuw.' });
    expect(performance.now() - from).toBeGreaterThanOrEqual(1400);
    expect(await start('<p>Daarna</p>')).toBe('%PDF');
    // The browser with that page is closed after the same time again, so nothing goes on with it.
    await expect.poll(() => stuck.isConnected(), { timeout: 15_000 }).toBe(false);
    expect(await start('<p>Nog een</p>')).toBe('%PDF');
  });
});
