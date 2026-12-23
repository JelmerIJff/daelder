export function PlaceholderPage({ title, phase }: { title: string; phase: number | null }) {
  return (
    <div className="flex flex-col gap-1">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="text-sm text-muted-foreground">{phase ? `Volgt in fase ${phase}.` : 'Het overzicht volgt in een latere fase.'}</p>
    </div>
  );
}
