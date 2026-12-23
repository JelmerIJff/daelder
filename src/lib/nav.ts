import { BanknoteIcon, BookOpenIcon, BookPlusIcon, ChartNoAxesColumnIcon, FileDownIcon, FileUpIcon, LayoutDashboardIcon, PackageIcon, SettingsIcon, UsersIcon } from 'lucide-react';

export const NAV_ITEMS = [
  { href: '/', title: 'Dashboard', icon: LayoutDashboardIcon, phase: null },
  { href: '/verkoop', title: 'Verkoop', icon: FileUpIcon, phase: null },
  { href: '/contacten', title: 'Contacten', icon: UsersIcon, phase: null },
  { href: '/producten', title: 'Producten', icon: PackageIcon, phase: null },
  { href: '/inkoop', title: 'Inkoop', icon: FileDownIcon, phase: 4 },
  { href: '/bank', title: 'Bank', icon: BanknoteIcon, phase: 5 },
  { href: '/rapporten', title: 'Rapporten', icon: ChartNoAxesColumnIcon, phase: null },
  { href: '/memoriaal', title: 'Memoriaal', icon: BookPlusIcon, phase: null },
  { href: '/grootboek', title: 'Grootboek', icon: BookOpenIcon, phase: null },
  { href: '/instellingen', title: 'Instellingen', icon: SettingsIcon, phase: null },
] as const;
