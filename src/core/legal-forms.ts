/**
 * The legal forms the onboarding shows. A form is supported when it has a profile in legal-form-profiles.ts
 * and everything of its phase works. One that is only listed below shows as coming later; the database
 * refuses it too (administrations_legal_form_check).
 */
export const SUPPORTED_LEGAL_FORMS = ['sole_proprietorship', 'partnership', 'private_limited', 'foundation_or_association'] as const;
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
