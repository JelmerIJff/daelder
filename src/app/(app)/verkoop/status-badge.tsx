import { Badge } from '@/components/ui/badge';

export function StatusBadge({ status, paid }: { status: 'draft' | 'final'; paid: boolean }) {
  if (status === 'draft') return <Badge variant="secondary">Concept</Badge>;
  if (paid) return <Badge variant="outline">Betaald</Badge>;
  return <Badge>Openstaand</Badge>;
}
