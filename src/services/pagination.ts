import { z } from 'zod';

export const listInput = z.object({
  limit: z.number().int().min(1).max(100).default(100),
  cursor: z.string().max(200).optional(),
  includeArchived: z.boolean().default(false),
});
export type ListInput = z.input<typeof listInput>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
