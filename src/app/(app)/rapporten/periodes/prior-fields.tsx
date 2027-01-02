import { Input } from '@/components/ui/input';
import { formatEuro, parseEuro } from '@/core/money';
import { type PriorRubrics, priorHasBase, priorHasVat, priorRubricsSchema } from '@/core/prior-figures';
import { RUBRIC_LABELS } from '@/core/reports';
import { formatDateNl } from '@/core/sales-invoice';
import { RUBRICS, type Rubric, rubricBaseWord } from '@/core/vat';

const AMOUNTS = [
  { amount: 'baseCents', word: rubricBaseWord, has: priorHasBase },
  { amount: 'vatCents', word: () => 'btw', has: priorHasVat },
] as const;

type Cell = `${Rubric}-${(typeof AMOUNTS)[number]['amount']}`;
/** The amounts as typed. */
export type PriorText = Partial<Record<Cell, string>>;

export function priorText(rubrics: PriorRubrics): PriorText {
  return Object.fromEntries(RUBRICS.flatMap((r) => AMOUNTS.filter((a) => a.has(r)).map(({ amount }) => [`${r}-${amount}`, formatEuro(rubrics[r][amount]).replace('EUR ', '')])));
}

function toCents(text: string): number | null {
  try {
    return parseEuro(text);
  } catch {
    return null;
  }
}

/** Null while an amount is not valid. */
export function toPriorRubrics(values: PriorText): PriorRubrics | null {
  const cents = (r: Rubric, { amount, has }: (typeof AMOUNTS)[number]) => (has(r) ? toCents(values[`${r}-${amount}`] ?? '') : 0);
  return priorRubricsSchema.safeParse(Object.fromEntries(RUBRICS.map((r) => [r, { baseCents: cents(r, AMOUNTS[0]), vatCents: cents(r, AMOUNTS[1]) }]))).data ?? null;
}

/** The figures of the previous package over the imported days of the quarter (B268), filled in from the auditfile. */
export function PriorFields({ quarter, through, values, onChange }: { quarter: number; through: string; values: PriorText; onChange: (values: PriorText) => void }) {
  return (
    <fieldset className="flex flex-col gap-2 text-sm" data-testid={`prior-figures-${quarter}`}>
      <legend className="mb-1 font-semibold">Cijfers van je vorige pakket, tot en met {formatDateNl(through)}</legend>
      <p className="text-muted-foreground">
        Deze dagen horen bij deze aangifte. De bedragen komen uit de auditfile. Vergelijk ze met het btw-overzicht van je vorige pakket over die dagen, en pas aan wat daar anders staat. Vul de exacte bedragen in; een negatief bedrag met een min.
      </p>
      <div className="grid grid-cols-[minmax(0,1fr)_6.5rem_6.5rem] items-center gap-x-2 border-t border-rule">
        <span className="py-1.5 font-semibold">Rubriek</span>
        <span className="py-1.5 text-right font-semibold">Grondslag</span>
        <span className="py-1.5 text-right font-semibold">Btw</span>
        {RUBRICS.map((r) => (
          <div key={r} className="col-span-3 grid grid-cols-subgrid items-center border-t py-1.5">
            {/* A label may break inside a word when nothing else fits: not every browser hyphenates Dutch. */}
            <span className="min-w-0 text-xs hyphens-auto wrap-anywhere">
              <span className="text-sm font-semibold">{r}</span> {RUBRIC_LABELS[r]}
            </span>
            {AMOUNTS.map(({ amount, word, has }) => {
              const cell: Cell = `${r}-${amount}`;
              const text = values[cell] ?? '';
              return has(r) ? (
                <Input
                  key={cell}
                  value={text}
                  onChange={(e) => onChange({ ...values, [cell]: e.target.value })}
                  aria-label={`Rubriek ${r}, ${word(r)}`}
                  aria-invalid={toCents(text) === null || undefined}
                  inputMode="text"
                  className="min-w-0 px-2 text-right tabular-nums"
                />
              ) : (
                <span key={cell} />
              );
            })}
          </div>
        ))}
      </div>
    </fieldset>
  );
}
