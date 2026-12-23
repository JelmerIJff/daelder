import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consumeRegistrationToken, createRegistrationToken, resolveRegistrationToken } from '../../src/lib/registration-tokens';
import { administrationClaims, listUserAdministrations, userHasMembership } from '../../src/lib/auth-memberships';
import { asOwner, createTenant, createUser, ownerUrl } from '../helpers/db';

let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: ownerUrl() });
  await owner.connect();
});

afterAll(async () => {
  await owner.end();
});

describe('one-time passkey registration links', () => {
  it('resolve to the user once', async () => {
    const userId = await createUser('Nieuw');
    const token = await createRegistrationToken(owner, userId);
    expect((await resolveRegistrationToken(token))?.id).toBe(userId);
    await consumeRegistrationToken(token);
    expect(await resolveRegistrationToken(token)).toBeNull();
  });

  it('store only a hash of the token', async () => {
    const userId = await createUser('Hash');
    const token = await createRegistrationToken(owner, userId);
    const rows = await asOwner<{ identifier: string }>('select identifier from auth.verifications where value = $1', [userId]);
    expect(rows.rows[0]?.identifier).not.toContain(token);
  });

  it('expire', async () => {
    const userId = await createUser('Verlopen');
    const token = await createRegistrationToken(owner, userId);
    await asOwner(`update auth.verifications set expires_at = now() - interval '1 minute' where value = $1`, [userId]);
    expect(await resolveRegistrationToken(token)).toBeNull();
  });

  it('reject garbage', async () => {
    expect(await resolveRegistrationToken('x')).toBeNull();
    expect(await resolveRegistrationToken("' or 1=1 --aaaaaaaaaaaaaaaaaaaaa")).toBeNull();
  });
});

describe('membership lookups for the auth layer', () => {
  it('answer only for the given user', async () => {
    const A = await createTenant('Lookup A');
    const B = await createTenant('Lookup B');
    expect(await listUserAdministrations(A.userId)).toEqual([A.administrationId]);
    expect(await userHasMembership(A.userId, A.administrationId)).toBe(true);
    expect(await userHasMembership(A.userId, B.administrationId)).toBe(false);
    expect(await userHasMembership(A.userId, 'not-a-uuid')).toBe(false);
  });
});

describe('access token claims', () => {
  it('carry the chosen administration and are refused without membership', async () => {
    const A = await createTenant('Claims A');
    const B = await createTenant('Claims B');
    const user = { id: A.userId };
    expect(await administrationClaims('administration_id', { user, referenceId: A.administrationId })).toEqual({ administration_id: A.administrationId });
    await expect(administrationClaims('administration_id', { user, referenceId: B.administrationId })).rejects.toThrow(/Geen lidmaatschap/);
    await expect(administrationClaims('administration_id', { user })).rejects.toThrow(/Geen lidmaatschap/);
    await asOwner('delete from memberships where user_id = $1', [A.userId]);
    await expect(administrationClaims('administration_id', { user, referenceId: A.administrationId })).rejects.toThrow(/Geen lidmaatschap/);
  });
});
