import { bootstrapDatabase, dropDatabase, ownerDb, runMigrations } from '../../src/db/admin';
import { TEST_ADMINISTRATION_ID, bookTestAdministration, createAdministration } from '../../src/db/seed';
import { TEST_DATABASE, testRoleUrls } from './urls';

/** Every run starts from an empty database: bootstrap, migrate and seed (proves the migrations). */
export default async function setup() {
  const urls = testRoleUrls();
  await dropDatabase(urls.superuserUrl, TEST_DATABASE);
  await bootstrapDatabase(urls);
  await runMigrations(urls.ownerUrl);
  const { db, close } = ownerDb(urls.ownerUrl);
  try {
    await db.transaction(async (tx) => {
      await createAdministration(tx, { id: TEST_ADMINISTRATION_ID, name: 'Testadministratie', bookkeepingStartDate: '2026-01-01' });
      await bookTestAdministration(tx, TEST_ADMINISTRATION_ID);
    });
  } finally {
    await close();
  }
}
