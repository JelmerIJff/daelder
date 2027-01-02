import { Alert, AlertDescription } from '@/components/ui/alert';
import { type VatSetting, bookedWithoutVatText, vatPeriodOn } from '@/core/vat-period';

/** In a form with a date from the day on that no VAT return is filed any more (B270). Booking refuses a VAT code then. */
export function WithoutVatNotice({ from, text = from && bookedWithoutVatText(from) }: { from: string; text?: string } | { from?: undefined; text: string }) {
  return (
    <Alert data-testid="without-vat-notice" role="note">
      <AlertDescription className="wrap-anywhere hyphens-auto">{text}</AlertDescription>
    </Alert>
  );
}

/** The day without returns when `date` lies on or after it, and null otherwise. */
export const noVatFrom = (vatExemptFrom: string | null, date: string | null): string | null =>
  vatPeriodOn({ vatPeriod: 'quarter', vatExemptFrom } satisfies VatSetting, date || null) === 'none' ? vatExemptFrom : null;
