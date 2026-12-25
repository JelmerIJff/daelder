import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseGateway } from './client-ip';

/**
 * What the person who runs this installation should know (PLAN.md fase 8, B93): shown on the dashboard and
 * in the log, never a reason to stop. The update script and the server are separate processes, so the notice
 * about an update without a backup goes through a file next to the documents, which survives a new container.
 */
export interface SystemNotice {
  code: 'update_without_backup' | 'untrusted_proxy' | 'insecure_address';
  title: string;
  message: string;
}

const g = globalThis as unknown as { __daelderUntrustedProxy?: string };

/** Traffic arrives through this proxy. When it is not in TRUSTED_PROXIES that is a notice, until it is. */
export function reportProxy(address: string, trusted: boolean): void {
  if (trusted) {
    // A proxy that is trusted by name may have been unknown for a moment, just after it started.
    if (g.__daelderUntrustedProxy === address) g.__daelderUntrustedProxy = undefined;
    return;
  }
  if (g.__daelderUntrustedProxy === address) return;
  g.__daelderUntrustedProxy = address;
  console.warn(`Requests arrive through a proxy at ${address} that is not in TRUSTED_PROXIES, so all visitors count as one for the limits. See docs/deploy.md.`);
}

export function resetNoticesForTests(): void {
  g.__daelderUntrustedProxy = undefined;
}

export const updateNoticeFile = (storageDir: string) => path.join(storageDir, '.daelder', 'update-notice.json');

/** Records that an update ran without a backup, or clears it (null). Never throws. */
export async function writeUpdateNotice(storageDir: string, reason: string | null, now = new Date()): Promise<void> {
  const file = updateNoticeFile(storageDir);
  try {
    if (reason === null) return await rm(file, { force: true });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ at: now.toISOString(), reason: reason.slice(0, 500) }));
  } catch (e) {
    console.error(`Could not write ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const BACKUP = /^(?:daelder|frugalbird)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z$/;

/** The notice about the last update, until a later backup exists. */
async function updateNotice(storageDir: string, backupDir: string | undefined): Promise<SystemNotice | null> {
  let notice: { at: string; reason: string };
  try {
    notice = JSON.parse(await readFile(updateNoticeFile(storageDir), 'utf8')) as typeof notice;
  } catch {
    return null;
  }
  const names = backupDir ? await readdir(backupDir).catch(() => []) : [];
  const later = names.some((n) => {
    const m = BACKUP.exec(n);
    return m !== null && Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) >= Math.floor(Date.parse(notice.at) / 1000) * 1000;
  });
  if (later) return null;
  return {
    code: 'update_without_backup',
    title: 'De laatste update is zonder backup uitgevoerd',
    message: `Voor de update kon geen backup worden gemaakt en sindsdien is er ook geen gelukt: ${notice.reason} Controleer de backupmap; hoe dat moet staat in docs/deploy.md.`,
  };
}

/** Passkeys and an encrypted connection need https, except on this computer itself. */
export function isInsecureAddress(appUrl: string): boolean {
  if (!URL.canParse(appUrl)) return false;
  const { protocol, hostname } = new URL(appUrl);
  return protocol === 'http:' && !/^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname);
}

export async function systemNotices(env: { APP_URL?: string; STORAGE_DIR?: string; BACKUP_DIR?: string } = process.env as Record<string, string>): Promise<SystemNotice[]> {
  const out: SystemNotice[] = [];
  const update = await updateNotice(path.resolve(env.STORAGE_DIR ?? './storage'), env.BACKUP_DIR);
  if (update) out.push(update);
  if (g.__daelderUntrustedProxy) {
    // A proxy on the computer itself comes in through the gateway of the container network. That address can
    // change when the network is made again, the word `gateway` keeps working.
    const gateway = await readFile('/proc/net/route', 'utf8').then(parseGateway, () => null);
    const value = g.__daelderUntrustedProxy === gateway ? 'gateway' : g.__daelderUntrustedProxy;
    out.push({
      code: 'untrusted_proxy',
      title: 'Je proxy is nog niet ingesteld',
      message: `De app krijgt verkeer via een proxy op ${g.__daelderUntrustedProxy} en kan bezoekers daardoor niet uit elkaar houden. Zet TRUSTED_PROXIES=${value} in je .env en start opnieuw met docker compose up -d. Doe dat alleen als je proxy het adres van de bezoeker zelf achteraan X-Forwarded-For zet; hoe je dat instelt staat in docs/deploy.md.`,
    });
  }
  if (isInsecureAddress(env.APP_URL ?? '')) {
    out.push({
      code: 'insecure_address',
      title: 'Je verbinding is niet versleuteld',
      message: `Het adres ${env.APP_URL} gebruikt http. Anderen op het netwerk kunnen meelezen en passkeys werken er niet. Gebruik https; hoe dat moet staat in docs/deploy.md.`,
    });
  }
  return out;
}
