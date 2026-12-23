import { requireMcpAuth } from '@better-auth/mcp';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { env } from '@/env';
import { ADMINISTRATION_CLAIM, getAuth } from '@/lib/auth';
import { newRequestId } from '@/services/context';
import { WRITE_TOOLS } from './tool-manifest';
import { createMcpServer } from './server';

let handler: McpHttpHandler | undefined;

function mcpHandler(): McpHttpHandler {
  handler ??= createMcpHandler(
    ({ authInfo }) => {
      const extra = authInfo?.extra as { userId?: string; administrationId?: string; requestId?: string } | undefined;
      // userId and administrationId come only from the verified token.
      if (!extra?.userId || !extra.administrationId) throw new Error('MCP request without verified token context');
      return createMcpServer({
        userId: extra.userId,
        administrationId: extra.administrationId,
        source: 'mcp',
        clientId: authInfo?.clientId || undefined,
        scopes: authInfo?.scopes ?? [],
        requestId: extra.requestId ?? newRequestId(),
      });
    },
    { legacy: 'stateless', responseMode: 'json' },
  );
  return handler;
}

function invalidToken(description: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: description }, id: null }), {
    status: 401,
    headers: { 'content-type': 'application/json', 'www-authenticate': `Bearer error="invalid_token", error_description="${description}"` },
  });
}

/** True when the JSON-RPC body (or batch) calls a write tool. */
async function callsWriteTool(req: Request): Promise<boolean> {
  const body: unknown = await req.clone().json().catch(() => null);
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((m) => {
    const msg = m as { method?: unknown; params?: { name?: unknown } } | null;
    return msg?.method === 'tools/call' && typeof msg.params?.name === 'string' && WRITE_TOOLS.has(msg.params.name);
  });
}

function insufficientScope(): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32003, message: 'insufficient_scope: this tool requires the write scope' }, id: null }), {
    status: 403,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer error="insufficient_scope", scope="read write", resource_metadata="${env().APP_URL}/.well-known/oauth-protected-resource/mcp"`,
    },
  });
}

/** POST /mcp: verify the token (signature, issuer, audience, expiry, scope), then serve MCP. */
export async function handleMcpPost(request: Request): Promise<Response> {
  const protectedHandler = requireMcpAuth(
    getAuth(),
    async (req, claims) => {
      const administrationId = claims[ADMINISTRATION_CLAIM];
      if (typeof administrationId !== 'string' || typeof claims.sub !== 'string') {
        return invalidToken('Token is not bound to an administration');
      }
      const scope = typeof claims.scope === 'string' ? claims.scope.split(' ').filter(Boolean) : [];
      if (!scope.includes('write') && (await callsWriteTool(req))) return insufficientScope();
      return mcpHandler().fetch(req, {
        authInfo: {
          token: '',
          clientId: typeof claims.azp === 'string' ? claims.azp : '',
          scopes: scope,
          expiresAt: claims.exp,
          extra: { userId: claims.sub, administrationId, requestId: newRequestId() },
        },
      });
    },
    {
      resource: `${env().APP_URL}/mcp`,
      requiredScopes: ['read'],
      // The keys are fetched over HTTP from this same server; APP_URL is not reachable inside the container.
      jwksUrl: new URL('/api/auth/jwks', env().INTERNAL_APP_URL ?? env().APP_URL).toString(),
    },
  );
  return protectedHandler(request);
}
