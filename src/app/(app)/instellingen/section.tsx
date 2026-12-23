/** A settings section: heading at the left and fields at the right when there is room, stacked otherwise. */
export function SettingsSection({ title, description, children }: { title: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="@container border-t border-rule pt-5 pb-8">
      <div className="grid gap-x-10 gap-y-4 @2xl:grid-cols-[14rem_1fr]">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg">{title}</h2>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
        <div className="min-w-0">{children}</div>
      </div>
    </section>
  );
}
