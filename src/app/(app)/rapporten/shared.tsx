import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatEuro } from '@/core/money';
import { formatDateNl, isIsoDate } from '@/core/sales-invoice';
import { todayInNetherlands } from '@/services/reports';

/** Where a journal entry or line comes from, as a link to the page of that record when one exists. */
export function sourceHref(sourceType: string, sourceId: string | null | undefined): string | null {
  if (!sourceId) return null;
  if (sourceType === 'sales_invoice') return `/verkoop/${sourceId}`;
  if (sourceType === 'purchase_document') return `/inkoop/${sourceId}`;
  if (sourceType === 'bank_transaction') return '/bank';
  return null;
}

export const SOURCE_LABELS: Record<string, string> = {
  sales_invoice: 'Verkoopfactuur',
  purchase_document: 'Inkoopbon',
  bank_transaction: 'Banktransactie',
  private_payment: 'Privébetaling',
  manual: 'Memoriaal',
  vat_return: 'Btw-aangifte',
  year_close: 'Jaarafsluiting',
  opening_balance: 'Beginbalans',
  ledger_import: 'Import',
};

export function sourceLabel(t: string): string {
  return SOURCE_LABELS[t] ?? t;
}

export function SourceLink({ sourceType, sourceId, children }: { sourceType: string; sourceId: string | null | undefined; children?: React.ReactNode }) {
  const href = sourceHref(sourceType, sourceId);
  const label = children ?? sourceLabel(sourceType);
  if (!href) return <span>{label}</span>;
  return (
    <Link href={href} className="underline-offset-4 hover:underline">
      {label}
    </Link>
  );
}

/** Amount cell, right aligned. Zero is shown as a dash when `dashZero`. */
export function Money({ cents, dashZero = false, className }: { cents: number; dashZero?: boolean; className?: string }) {
  if (dashZero && cents === 0) return <span className="text-muted-foreground">-</span>;
  return <span className={`tabular-nums ${cents < 0 ? 'text-red-700 dark:text-red-400' : ''} ${className ?? ''}`}>{formatEuro(cents)}</span>;
}

export { formatDateNl };

type Params = Record<string, string | string[] | undefined>;

export function param(p: Params, key: string): string | undefined {
  const v = p[key];
  const s = Array.isArray(v) ? v[0] : v;
  return s && s.trim() !== '' ? s.trim() : undefined;
}

export function currentYear(): number {
  return Number(todayInNetherlands().slice(0, 4));
}

export function parseYear(p: Params, key = 'jaar'): number {
  const v = Number(param(p, key));
  return Number.isInteger(v) && v >= 1900 && v <= 9999 ? v : currentYear();
}

/** A date from the query string, or `fallback` when missing or not a real date. */
export function parseDate(p: Params, key: string, fallback: string): string {
  const v = param(p, key);
  return v && isIsoDate(v) ? v : fallback;
}

export function yearChoices(selected: number): number[] {
  const now = currentYear();
  const years = new Set<number>([selected]);
  for (let y = now + 1; y >= now - 6; y--) years.add(y);
  return [...years].sort((a, b) => b - a);
}

export function YearSelect({ year, name = 'jaar', id = 'jaar' }: { year: number; name?: string; id?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>Jaar</Label>
      <NativeSelect id={id} name={name} defaultValue={String(year)} className="w-28">
        {yearChoices(year).map((y) => (
          <option key={y} value={y}>
            {y}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

export function DateInput({ label, name, value, id }: { label: string; name: string; value: string; id?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id ?? name}>{label}</Label>
      <Input id={id ?? name} name={name} type="date" defaultValue={value} className="w-40" />
    </div>
  );
}

/** A GET form: filters live in the URL, so every view can be bookmarked and needs no client code. */
export function FilterForm({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <form method="get" className="mb-6 flex flex-wrap items-end gap-3" data-testid={testId}>
      {children}
      <Button type="submit" variant="outline">
        Tonen
      </Button>
    </form>
  );
}

export function NextPageLink({ href }: { href: string }) {
  return (
    <div className="mt-4">
      <Button variant="outline" nativeButton={false} render={<Link href={href} />}>
        Volgende pagina
      </Button>
    </div>
  );
}

export function qs(values: Record<string, string | number | null | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
}
