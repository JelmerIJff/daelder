import { type AppIcon, BankIcon, ContactsIcon, DashboardIcon, JournalIcon, LedgerIcon, ProductsIcon, PurchaseIcon, ReportsIcon, SalesIcon, SettingsIcon } from '@/components/icons';

import type { ResultWords } from '@/core/legal-form-profiles';
import type { VatPeriod } from '@/core/vat-period';

export interface NavItem {
  href: string;
  title: string;
  icon: AppIcon;
  /** Which work count (see getWorkCounts) is shown behind the title. */
  count?: 'bank' | 'purchases';
}

export const NAV_GROUPS: NavItem[][] = [
  [{ href: '/', title: 'Dashboard', icon: DashboardIcon }],
  [
    { href: '/bank', title: 'Bank', icon: BankIcon, count: 'bank' },
    { href: '/inkoop', title: 'Inkoop', icon: PurchaseIcon, count: 'purchases' },
    { href: '/verkoop', title: 'Verkoop', icon: SalesIcon },
  ],
  [
    { href: '/contacten', title: 'Contacten', icon: ContactsIcon },
    { href: '/producten', title: 'Producten', icon: ProductsIcon },
  ],
  [
    { href: '/rapporten', title: 'Rapporten', icon: ReportsIcon },
    { href: '/memoriaal', title: 'Memoriaal', icon: JournalIcon },
    { href: '/grootboek', title: 'Grootboek', icon: LedgerIcon },
  ],
];

export const SETTINGS_ITEM: NavItem = { href: '/instellingen', title: 'Instellingen', icon: SettingsIcon };

/** The reports, shown in the menu below Rapporten and as the list on the overview page. */
export const REPORT_LINKS = [
  { href: '/rapporten/btw', title: 'Btw-overzicht', text: 'Per kwartaal of jaar, per rubriek van de aangifte, met drill-down naar de boekingsregels en de ICP-lijst.' },
  { href: '/rapporten/winst-verlies', title: 'Winst en verlies', text: 'Omzet en kosten per rekening over een periode.' },
  { href: '/rapporten/balans', title: 'Balans', text: 'Activa, schulden en eigen vermogen op een datum.' },
  { href: '/rapporten/openstaande-posten', title: 'Openstaande posten', text: 'Debiteuren en crediteuren met het aantal dagen te laat.' },
  { href: '/rapporten/grootboekkaart', title: 'Grootboekkaart', text: 'Alle boekingen op een rekening met lopend saldo.' },
  { href: '/rapporten/journaal', title: 'Journaal', text: 'Doorzoekbaar overzicht van alle journaalposten met hun regels.' },
  { href: '/rapporten/kolommenbalans', title: 'Kolommenbalans', text: 'Beginsaldo, debet, credit en eindsaldo per rekening.' },
  { href: '/rapporten/periodes', title: 'Periodes', text: 'Status per kwartaal: open, btw afgesloten of jaar afgesloten.' },
  { href: '/rapporten/export', title: 'Export', text: 'Alle tabellen als CSV, alle documenten als zip en het jaaroverzicht als pdf.' },
];

const PARTNER_REPORT = { href: '/rapporten/vennoten', title: 'Kapitaal per vennoot', text: 'Begin, stortingen, opnamen, winstaandeel en eind van elke vennoot.' };

/**
 * The reports of an administration; without VAT returns there is no VAT report and there are no quarters to close.
 * Only a vof or maatschap has the capital per partner. `result` names the report of income and costs for the legal form.
 */
export function reportLinks(vatPeriod: VatPeriod, hasPartners = false, result?: Pick<ResultWords, 'title' | 'summary'>) {
  const named = result ? REPORT_LINKS.map((r) => (r.href === '/rapporten/winst-verlies' ? { ...r, title: result.title, text: result.summary } : r)) : REPORT_LINKS;
  const links = hasPartners ? named.flatMap((r) => (r.href === '/rapporten/balans' ? [r, PARTNER_REPORT] : [r])) : named;
  if (vatPeriod === 'quarter') return links;
  return links.filter((r) => r.href !== '/rapporten/btw').map((r) => (r.href === '/rapporten/periodes' ? { ...r, text: 'Status per boekjaar: open of afgesloten.' } : r));
}

export function isActive(item: Pick<NavItem, 'href'>, pathname: string): boolean {
  return item.href === '/' ? pathname === '/' : pathname === item.href || pathname.startsWith(`${item.href}/`);
}
