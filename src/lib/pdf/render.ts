import { type Browser, chromium } from 'playwright';
import { ServiceError } from '@/services/context';

/** HTML to PDF with headless Chromium (PLAN.md 3). One browser per process, a fresh page per document. */

/** An invoice takes less than a second. Half of what one export spends on PDFs, so after a page that hangs it goes on with the next. */
export const RENDER_LIMIT_MS = 15_000;

const g = globalThis as unknown as { __daelderBrowser?: Promise<Browser> };

/** What Chromium needs from the environment, and not the passwords and keys of the server. */
function browserEnv(): Record<string, string> {
  const keep = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LD_LIBRARY_PATH', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE'];
  return Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
}

function browser(): Promise<Browser> {
  if (g.__daelderBrowser) return g.__daelderBrowser;
  const launched = chromium.launch({ headless: true, env: browserEnv() });
  // Only this one: after a time limit there can be a newer browser already.
  const forget = () => {
    if (g.__daelderBrowser === launched) g.__daelderBrowser = undefined;
  };
  launched.then((b) => b.on('disconnected', forget), forget);
  g.__daelderBrowser = launched;
  return launched;
}

/** Chromium has no time limit of its own for making a PDF. After `limitMs` this refuses, and the next PDF gets a new browser. */
export async function renderPdf(html: string, limitMs = RENDER_LIMIT_MS): Promise<Uint8Array> {
  const running = browser();
  const used = await running;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (g.__daelderBrowser === running) g.__daelderBrowser = undefined;
      // Another PDF that is being made in this browser gets the time it has.
      setTimeout(() => void used.close().catch(() => undefined), limitMs).unref();
      reject(new ServiceError('rate_limited', 'Het maken van de pdf duurde te lang en is gestopt. Probeer het over een paar minuten opnieuw.'));
    }, limitMs);
  });
  try {
    return await Promise.race([render(used, html), limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function render(used: Browser, html: string): Promise<Uint8Array> {
  const context = await used.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    // No network: the HTML is self-contained (logo as data URI).
    await page.route('**/*', (route) => (route.request().url().startsWith('data:') ? route.continue() : route.abort()));
    await page.setContent(html, { waitUntil: 'load' });
    return new Uint8Array(await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }));
  } finally {
    await context.close();
  }
}

export async function closePdfBrowser(): Promise<void> {
  const b = await g.__daelderBrowser?.catch(() => undefined);
  g.__daelderBrowser = undefined;
  await b?.close();
}
