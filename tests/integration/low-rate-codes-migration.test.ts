import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { STANDARD_VAT_CODES } from '../../src/core/seed-data';
import { dropDatabase, runMigrations } from '../../src/db/admin';
import { restoreBackup } from '../../src/db/backup';
import { LocalStorage } from '../../src/lib/storage';
import { ensurePgTools, inDatabase } from '../helpers/pg-tools';
import { TEST_DATABASE, testRoleUrls } from '../helpers/urls';

// B285, B286: 0056 gives administrations from before the codes that new ones get, and none beside a code that does the same.

const RELEASE = path.resolve(import.meta.dirname, '../fixtures/releases/0.6.3');
const DATABASE = `${TEST_DATABASE}_low_rate`;
const urls = inDatabase(testRoleUrls(), DATABASE);
const NEW = ['IVERL9', 'IEUD9', 'IEUG9', 'IBEUD9', 'IINV', 'IINV9'];
let db: pg.Client;
let work: string;

beforeAll(async () => {
  ensurePgTools();
  work = await mkdtemp(path.join(os.tmpdir(), 'daelder-low-rate-'));
  await dropDatabase(urls.superuserUrl, DATABASE);
  await restoreBackup({ from: path.join(RELEASE, 'backup'), urls, storage: new LocalStorage(path.join(work, 'storage')) });
  db = new pg.Client({ connectionString: urls.ownerUrl });
  await db.connect();
}, 120_000);
afterAll(async () => {
  await db?.end();
  await dropDatabase(urls.superuserUrl, DATABASE);
  await rm(work, { recursive: true, force: true });
});

it('adds the codes once, as new administrations have them, and leaves every other code alone', async () => {
  const add = async (name: string, codes: { code: string; name: string; rate: number; rubric: string; archived?: boolean }[] = []) => {
    const id = (await db.query<{ id: string }>('insert into administrations (name) values ($1) returning id', [name])).rows[0]!.id;
    // What every administration has: services from outside the EU, in the same rubric as import.
    for (const c of [{ code: 'IBEUD', name: 'Inkoop diensten buiten EU, btw verlegd', rate: 2100, rubric: '4a' }, ...codes] as typeof codes) {
      await db.query(
        `insert into vat_codes (administration_id, code, name, direction, rate_bps, mechanism, base_rubric, vat_rubric, deduction_rubric, archived_at) values ($1, $2, $3, 'purchase', $4, 'reverse_charge', $5, $5, '5b', $6)`,
        [id, c.code, c.name, c.rate, c.rubric, c.archived ? new Date() : null],
      );
    }
    return id;
  };
  await add('plain');
  await add('own domestic', [{ code: 'BOUW9', name: 'Onderaanneming laag', rate: 900, rubric: '2a', archived: true }]);
  await add('own eu', [{ code: 'EU9', name: 'EU laag', rate: 900, rubric: '4b' }]);
  // A name says nothing about what a code is for: only IINV and IINV9 are for import.
  await add('own import', [{ code: 'ART23', name: 'Import art. 23', rate: 2100, rubric: '4a' }]);
  await add('own IINV', [{ code: 'IINV', name: 'Iets uit de VS', rate: 2100, rubric: '4a' }]);
  await add('own services', [{ code: 'DIENST9', name: 'Diensten wereld laag', rate: 900, rubric: '4a' }]);
  await add('same abbreviation', [{ code: 'IEUD9', name: 'Iets anders', rate: 500, rubric: '4b' }]);
  // One that is read-only gets them as well.
  await db.query('insert into read_only_administrations (administration_id) values ($1)', [await add('read only')]);
  // Without the text on the invoice: 0038 fills in the one of VVRIJ on the way.
  const everyCode = async () => (await db.query<{ id: string }>('select id, administration_id, code, name, direction, rate_bps, mechanism, base_rubric, vat_rubric, deduction_rubric, period_basis, archived_at from vat_codes order by id')).rows;
  const before = await everyCode();

  await runMigrations(urls.ownerUrl);

  const known = new Set(before.map((r) => r.id));
  expect((await everyCode()).filter((r) => known.has(r.id))).toEqual(before);
  const added = (await db.query<{ name: string; codes: string[] }>(
    `select a.name, array_agg(c.code order by c.code) as codes from administrations a join vat_codes c on c.administration_id = a.id where c.id <> all($1) group by a.id, a.name order by a.name`,
    [[...known]],
  )).rows;
  const of = (name: string) => added.find((r) => r.name === name)?.codes;
  const all = [...NEW].sort();
  const without = (...codes: string[]) => all.filter((c) => !codes.includes(c));
  expect(of('plain')).toEqual(all);
  expect(of('read only')).toEqual(all);
  expect(of('own domestic')).toEqual(without('IVERL9'));
  expect(of('own eu')).toEqual(without('IEUD9', 'IEUG9'));
  expect(of('own import')).toEqual(all);
  expect(of('own IINV')).toEqual(without('IINV'));
  expect(of('own services')).toEqual(without('IBEUD9'));
  expect(of('same abbreviation')).toEqual(without('IEUD9'));
  // The administrations of the release itself too.
  const total = (await db.query<{ n: number }>('select count(*)::int as n from administrations')).rows[0]!.n;
  expect(added).toHaveLength(total);

  const { rows } = await db.query(
    `select c.code, c.name, c.direction, c.rate_bps as "rateBps", c.mechanism, c.base_rubric as "baseRubric", c.vat_rubric as "vatRubric", c.deduction_rubric as "deductionRubric",
            c.period_basis as "periodBasis", c.requires_customer_vat_id as "requiresCustomerVatId", c.invoice_note as "invoiceNote"
       from vat_codes c join administrations a on a.id = c.administration_id where a.name = 'plain' and c.code <> 'IBEUD' order by c.code`,
  );
  expect(rows).toEqual(STANDARD_VAT_CODES.filter((c) => NEW.includes(c.code)).sort((a, b) => (a.code < b.code ? -1 : 1)));
}, 60_000);
