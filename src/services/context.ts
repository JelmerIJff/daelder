import { randomUUID } from 'node:crypto';
import type { MembershipRole } from '@/db/tenant';

/** Who is acting, for which administration and through which channel. */
export interface Ctx {
  userId: string;
  administrationId: string;
  source: 'ui' | 'mcp' | 'system';
  clientId?: string;
  /** OAuth scopes of the MCP token; absent for UI and system. Write tools require 'write'. */
  scopes?: readonly string[];
  requestId: string;
}

export interface ResolvedCtx extends Ctx {
  role: MembershipRole;
}

export function newRequestId(): string {
  return randomUUID();
}

export class ServiceError extends Error {
  constructor(
    public readonly code: 'not_found' | 'forbidden' | 'validation' | 'conflict' | 'rate_limited',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ServiceError('not_found', `${what} niet gevonden.`);
