import { cn } from 'cn';
import { formatEuro } from '@/core/money';

/**
 * An amount. In a table whose heading already says EUR, `bare` hides the currency on screen;
 * it stays in the text for screen readers.
 */
export function Money({ cents, dashZero = false, bare = false, className }: { cents: number; dashZero?: boolean; bare?: boolean; className?: string }) {
  if (dashZero && cents === 0) return <span className="text-muted-foreground">-</span>;
  const text = formatEuro(cents);
  return (
    <span className={cn('whitespace-nowrap tabular-nums', cents < 0 && 'text-destructive', className)}>
      {bare ? (
        <>
          <span className="sr-only">EUR </span>
          {text.slice(4)}
        </>
      ) : (
        text
      )}
    </span>
  );
}
