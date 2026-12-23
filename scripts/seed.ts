import { eq } from 'drizzle-orm';
import { ownerDb } from '../src/db/admin';
import { administrations } from '../src/db/schema/public';
import { TEST_ADMINISTRATION_ID, bookTestAdministration, createAdministration, seedStandardSchema } from '../src/db/seed';
import { required } from './env';

// Loads the standard chart of accounts and VAT codes into every administration, and creates the
// fixed test administration with its bookings when it does not exist yet.
const { db, close } = ownerDb(required('DATABASE_OWNER_URL'));
try {
  await db.transaction(async (tx) => {
    const existing = await tx.select({ id: administrations.id }).from(administrations).where(eq(administrations.id, TEST_ADMINISTRATION_ID));
    if (existing.length === 0) {
      await createAdministration(tx, { id: TEST_ADMINISTRATION_ID, name: 'Testadministratie', bookkeepingStartDate: '2026-01-01' });
      await bookTestAdministration(tx, TEST_ADMINISTRATION_ID);
      console.log('Created the test administration with its bookings.');
    }
    for (const a of await tx.select({ id: administrations.id }).from(administrations)) {
      await seedStandardSchema(tx, a.id);
    }
  });
  console.log('Seed done.');
} finally {
  await close();
}
