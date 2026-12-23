import { SignJWT, generateKeyPair } from 'jose';
import { ADMINISTRATION_CLAIM, getAuth } from '../../src/lib/auth';

export interface TokenOptions {
  userId: string;
  administrationId?: string;
  scope?: string;
  expiresInSeconds?: number;
  audience?: string;
  issuer?: string;
  clientId?: string;
}

async function claims(o: TokenOptions) {
  const ctx = await getAuth().$context;
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: o.userId,
    azp: o.clientId ?? 'https://client.example.test/metadata.json',
    scope: o.scope ?? 'read write',
    iss: o.issuer ?? ctx.baseURL,
    aud: o.audience ?? `${process.env.APP_URL}/mcp`,
    iat: now - 5,
    exp: now + (o.expiresInSeconds ?? 600),
    ...(o.administrationId ? { [ADMINISTRATION_CLAIM]: o.administrationId } : {}),
  };
}

/** An access token signed with the authorization server's own key (as /oauth2/token issues them). */
export async function signAccessToken(o: TokenOptions): Promise<string> {
  const payload = await claims(o);
  const { token } = await getAuth().api.signJWT({ body: { payload, overrideOptions: { jwt: { issuer: payload.iss, audience: payload.aud, expirationTime: payload.exp } } } });
  return token;
}

/** The same claims signed with a foreign key. */
export async function signWithForeignKey(o: TokenOptions): Promise<string> {
  const { privateKey } = await generateKeyPair('EdDSA');
  return new SignJWT(await claims(o)).setProtectedHeader({ alg: 'EdDSA', kid: 'foreign' }).sign(privateKey);
}
