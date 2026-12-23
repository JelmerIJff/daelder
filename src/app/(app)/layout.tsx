import { AppSidebar } from '@/components/app-sidebar';
import { ThemeToggle } from '@/components/theme-toggle';
import { Separator } from '@/components/ui/separator';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar';
import { getSession, requireSessionCtx } from '@/lib/session';
import { getAdministration } from '@/services/administration';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireSessionCtx();
  const [administration, session] = await Promise.all([getAdministration(ctx), getSession()]);
  return (
    <SidebarProvider>
      <AppSidebar userName={session?.user.name ?? ''} />
      <SidebarInset>
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger aria-label="Zijbalk in- of uitklappen" />
          <Separator orientation="vertical" className="h-4" />
          <span className="truncate text-sm font-medium" data-testid="administration-name">{administration.name}</span>
          <div className="ml-auto"><ThemeToggle /></div>
        </header>
        <main className="flex-1 p-6">{children}</main>
      </SidebarInset>
    </SidebarProvider>
  );
}
