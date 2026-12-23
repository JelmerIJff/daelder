import { handleMcpPost } from '@/mcp/http';

export const dynamic = 'force-dynamic';

export function POST(request: Request): Promise<Response> {
  return handleMcpPost(request);
}
