import { Badge } from '@/components/ui/badge';

export function PurchaseStatusBadge({ status, paid }: { status: 'draft' | 'booked' | 'reversed'; paid: boolean }) {
  if (status === 'draft') return <Badge variant="secondary">Concept</Badge>;
  if (status === 'reversed') return <Badge variant="destructive">Tegengeboekt</Badge>;
  if (paid) return <Badge variant="outline">Betaald</Badge>;
  return <Badge>Geboekt</Badge>;
}

const EXTRACTION_LABELS = { pending: 'Wordt uitgelezen', succeeded: 'Uitgelezen', failed: 'Uitlezen mislukt' } as const;

export function ExtractionBadge({ status }: { status: 'pending' | 'succeeded' | 'failed' | null }) {
  if (!status) return null;
  return <Badge variant={status === 'failed' ? 'destructive' : 'outline'}>{EXTRACTION_LABELS[status]}</Badge>;
}
