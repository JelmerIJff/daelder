/**
 * The legal forms the onboarding shows. Only the sole proprietorship works: the standard ledger schema,
 * private bookings and the year closing are made for it. The others are listed so that people know
 * before they start; the database refuses them too (administrations_legal_form_check).
 */
export const SUPPORTED_LEGAL_FORMS = ['sole_proprietorship'] as const;
export type LegalForm = (typeof SUPPORTED_LEGAL_FORMS)[number];

export const LEGAL_FORMS: { id: string; name: string; description: string }[] = [
  { id: 'sole_proprietorship', name: 'Eenmanszaak', description: 'Eén eigenaar, ook als je zzp’er bent' },
  { id: 'partnership', name: 'Vof of maatschap', description: 'Samen met een of meer vennoten' },
  { id: 'private_limited', name: 'Bv', description: 'Ook als holding' },
  { id: 'foundation_or_association', name: 'Stichting of vereniging', description: 'Zonder eigenaar' },
];

export function isSupportedLegalForm(id: string): id is LegalForm {
  return (SUPPORTED_LEGAL_FORMS as readonly string[]).includes(id);
}
