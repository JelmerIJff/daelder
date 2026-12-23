import { parseArgs } from 'node:util';
import { createBackup, pruneBackups } from '../src/db/backup';
import { getStorage } from '../src/lib/storage';
import { required } from './env';

// Writes a backup (database dump under the backup role plus every document) into BACKUP_DIR.
// Usage: pnpm backup [--dir <folder>] [--keep <n>] [--every <hours>]
// --keep removes the oldest backups beyond n; --every keeps running and makes a backup every n hours.
const { values } = parseArgs({ options: { dir: { type: 'string' }, keep: { type: 'string' }, every: { type: 'string' } } });
const dir = values.dir ?? required('BACKUP_DIR');
const keep = values.keep ?? process.env.BACKUP_KEEP;
const everyHours = values.every ? Number(values.every) : undefined;
if (everyHours !== undefined && !(everyHours > 0)) throw new Error('--every needs a positive number of hours');

async function once(): Promise<void> {
  const { path, manifest } = await createBackup({ backupUrl: required('DATABASE_BACKUP_URL'), storage: getStorage(), dir });
  console.log(`Backup written: ${path} (${manifest.documents.length} documents)`);
  if (keep) {
    const removed = await pruneBackups(dir, Number(keep));
    if (removed.length) console.log(`Removed old backups: ${removed.join(', ')}`);
  }
}

if (everyHours === undefined) {
  await once();
} else {
  for (;;) {
    try {
      await once();
    } catch (e) {
      // Keep the loop alive: the next run may succeed (database restarting, disk full and cleaned up).
      console.error(`Backup failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    await new Promise((r) => setTimeout(r, everyHours * 3_600_000));
  }
}
