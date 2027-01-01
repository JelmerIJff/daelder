/**
 * The answers to "Doe je btw-aangifte?" on the first setup. Returns per month or year only exist on that screen: Daelder
 * cannot do them yet, so that answer is refused with its message and never reaches the service. The small businesses
 * scheme (`kor`) goes to the service with the day it applies from (B273).
 */
export const VAT_CHOICES: readonly { value: string; label: string; refusal?: string }[] = [
  { value: 'quarter', label: 'Ja, per kwartaal' },
  {
    value: 'month_or_year',
    label: 'Ja, per maand of per jaar',
    refusal: 'Daelder rekent de btw nu alleen per kwartaal uit. Je aangifte zou dus niet kloppen. We laten je hier nog niet beginnen.',
  },
  { value: 'none', label: 'Nee' },
  { value: 'kor', label: 'Ik gebruik de KOR' },
];

export const vatRefusal = (value: string): string | undefined => VAT_CHOICES.find((c) => c.value === value)?.refusal;
