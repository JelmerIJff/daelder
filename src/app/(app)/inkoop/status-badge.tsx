import { Badge } from '@/components/ui/badge';

export function PurchaseStatusBadge({ status, paid }: { status: 'draft' | 'booked' | 'reversed'; paid: boolean }) {
  // A draft still needs work, hence the marker.
  if (status === 'draft') return <Badge className="bg-mark text-mark-foreground">Concept</Badge>;
  if (status === 'reversed') return <Badge variant="destructive">Tegengeboekt</Badge>;
  if (paid) return <Badge variant="secondary">Betaald</Badge>;
  return <Badge variant="outline">Geboekt</Badge>;
}

const EXTRACTION_LABELS = { pending: 'Wordt uitgelezen', succeeded: 'Uitgelezen', failed: 'Uitlezen mislukt' } as const;

export function ExtractionBadge({ status }: { status: 'pending' | 'succeeded' | 'failed' | null }) {
  if (!status) return null;
  return <Badge variant={status === 'failed' ? 'destructive' : 'outline'}>{EXTRACTION_LABELS[status]}</Badge>;
}
