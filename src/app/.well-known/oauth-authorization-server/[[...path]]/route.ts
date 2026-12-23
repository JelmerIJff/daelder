import { getAuth } from '@/lib/auth';

// OAuth discovery documents (RFC 9728 / RFC 8414) live at the origin root; Better Auth serves them.
export const dynamic = 'force-dynamic';

export function GET(request: Request): Promise<Response> {
  return getAuth().handler(request);
}
