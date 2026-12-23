import { Alert, AlertDescription } from '@/components/ui/alert';
import { Label } from '@/components/ui/label';
import type { ErrorDetail } from '@/lib/action';

export function Field({ label, htmlFor, hint, children, className }: { label: string; htmlFor: string; hint?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`flex flex-col gap-1.5 ${className ?? ''}`}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function FormError({ error, details }: { error: string | null; details?: ErrorDetail[] }) {
  if (!error) return null;
  return (
    <Alert variant="destructive" data-testid="form-error">
      <AlertDescription>
        <p>{error}</p>
        {details && details.length > 0 && (
          <ul className="mt-1 list-disc pl-5">
            {details.map((d, i) => (
              <li key={`${d.code ?? ''}-${i}`}>{d.message}</li>
            ))}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function FormSuccess({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="text-sm text-green-700 dark:text-green-400" data-testid="form-success" role="status">
      {message}
    </p>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
