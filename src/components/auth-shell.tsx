import { FeatherIcon } from 'lucide-react';
import { ThemeToggle } from '@/components/theme-toggle';

/** Centered layout for the pre-login screens. */
export function AuthShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="relative flex min-h-svh flex-col items-center justify-center gap-6 p-4">
      <div className="absolute top-3 right-3"><ThemeToggle /></div>
      <div className="flex items-center gap-2 text-lg font-semibold tracking-tight">
        <FeatherIcon className="size-5" aria-hidden /> Frugalbird
      </div>
      <div className="w-full max-w-sm">{children}</div>
    </main>
  );
}
