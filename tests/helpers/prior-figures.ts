import type pg from 'pg';
import { type PriorRubrics } from '../../src/core/prior-figures';
import { quarterRange } from '../../src/core/vat-closing';
import { type VatQuarter, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { type Ctx } from '../../src/services/context';
import { type Books, type RawLine, addEntry } from './vat-corrections';

// The return over a quarter of which an auditfile holds the first days (B268).

/** What the auditfile has over those days, with other amounts for some rubrics. */
export async function priorFigures(ctx: Ctx, q: { year: number; quarter: number }, other: Partial<PriorRubrics> = {}): Promise<PriorRubrics> {
  return { ...(await getVatQuarter(ctx, { year: q.year, quarter: q.quarter })).prior!.rubrics, ...other };
}

/** Closes such a quarter with the figures of the auditfile, as the screen proposes them. */
export async function closeSplitQuarter(ctx: Ctx, input: Parameters<typeof closeVatQuarter>[1]): Promise<VatQuarter> {
  return closeVatQuarter(ctx, { prior: await priorFigures(ctx, input), ...input });
}

/** A regular return as rows: the return, its closing entry and its lock. */
export async function storeReturn(c: pg.Client, t: Books, s: { year: number; quarter: number; rubrics: unknown; payableCents: number; lines: RawLine[] }): Promise<string> {
  const { start, end } = quarterRange(s.year, s.quarter);
  const r = await c.query<{ id: string }>(
    `insert into vat_returns (administration_id, period_start, period_end, rubrics, payable_cents, created_via) values ($1, $2, $3, $4, $5, 'system') returning id`,
    [t.administrationId, start, end, JSON.stringify(s.rubrics), s.payableCents],
  );
  const id = r.rows[0]!.id;
  if (s.lines.length > 0) await addEntry(c, t, { date: end, lines: s.lines, source: 'vat_return', vatReturnId: id });
  await c.query(`insert into period_locks (administration_id, kind, start_date, end_date, vat_return_id) values ($1, 'vat', $2, $3, $4)`, [t.administrationId, start, end, id]);
  return id;
}
