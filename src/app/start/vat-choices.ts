/**
 * The answers to "Doe je btw-aangifte?" on the first setup. Two of them only exist on that screen: Daelder
 * cannot do them yet, so they are refused with their message and never reach the service.
 */
export const VAT_CHOICES: readonly { value: string; label: string; refusal?: string }[] = [
  { value: 'quarter', label: 'Ja, per kwartaal' },
  {
    value: 'month_or_year',
    label: 'Ja, per maand of per jaar',
    refusal: 'Daelder rekent de btw nu alleen per kwartaal uit. Je aangifte zou dus niet kloppen. We laten je hier nog niet beginnen.',
  },
  { value: 'none', label: 'Nee' },
  {
    value: 'kor',
    label: 'Ik gebruik de KOR',
    refusal: 'Daelder kan nog niet rekenen met de kleineondernemersregeling. Je btw zou dus niet kloppen. We laten je hier nog niet beginnen.',
  },
];

export const vatRefusal = (value: string): string | undefined => VAT_CHOICES.find((c) => c.value === value)?.refusal;
