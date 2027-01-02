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
});
