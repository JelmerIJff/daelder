'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const LINKS = [
  { href: '/rapporten', title: 'Overzicht', exact: true },
  { href: '/rapporten/btw', title: 'Btw-overzicht' },
  { href: '/rapporten/winst-verlies', title: 'Winst en verlies' },
  { href: '/rapporten/balans', title: 'Balans' },
  { href: '/rapporten/openstaande-posten', title: 'Openstaande posten' },
  { href: '/rapporten/grootboekkaart', title: 'Grootboekkaart' },
  { href: '/rapporten/journaal', title: 'Journaal' },
  { href: '/rapporten/kolommenbalans', title: 'Kolommenbalans' },
  { href: '/rapporten/periodes', title: 'Periodes' },
  { href: '/rapporten/export', title: 'Export' },
];

export function ReportsNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Rapporten" className="mb-6 flex flex-wrap gap-1 border-b pb-2" data-testid="reports-nav">
      {LINKS.map((l) => {
        const active = l.exact ? pathname === l.href : pathname.startsWith(l.href);
        return (
          <Link
            key={l.href}
            href={l.href}
            aria-current={active ? 'page' : undefined}
            className={`rounded-md px-3 py-1.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${active ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}`}
          >
            {l.title}
          </Link>
        );
      })}
    </nav>
  );
}
