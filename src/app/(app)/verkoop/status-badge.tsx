import { Badge } from '@/components/ui/badge';

export function StatusBadge({ status, paid, overdue = false }: { status: 'draft' | 'final'; paid: boolean; overdue?: boolean }) {
  if (status === 'draft') return <Badge variant="outline">Concept</Badge>;
  if (paid) return <Badge variant="secondary">Betaald</Badge>;
  if (overdue) return <Badge variant="destructive">Te laat</Badge>;
  return <Badge variant="outline">Openstaand</Badge>;
}
