import http from 'node:http';
import { getAuth } from '../../src/lib/auth';
import { handleMcpPost } from '../../src/mcp/http';

/**
 * Serves the real route handlers (Better Auth under /api/auth, MCP on POST /mcp) on APP_URL,
 * so the MCP client and the JWKS lookup go over HTTP as in production. With `listenUrl` the server
 * listens there instead, and APP_URL is only its public name (as behind a Docker port mapping).
 */
export async function startAppServer(listenUrl?: string): Promise<{ url: string; close: () => Promise<void> }> {
  const appUrl = new URL(process.env.APP_URL ?? '');
  const listen = listenUrl ? new URL(listenUrl) : appUrl;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(new URL(req.url ?? '/', appUrl), {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      });
      let response: Response;
      if (request.url.startsWith(`${appUrl.origin}/api/auth`)) response = await getAuth().handler(request);
      else if (new URL(request.url).pathname === '/mcp') {
        response = request.method === 'POST' ? await handleMcpPost(request) : new Response(null, { status: 405, headers: { allow: 'POST' } });
      } else response = new Response('not found', { status: 404 });
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(e));
    }
  });
  await new Promise<void>((resolve) => server.listen(Number(listen.port), listen.hostname, resolve));
  return { url: listen.origin, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
