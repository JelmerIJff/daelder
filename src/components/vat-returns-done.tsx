'use client';

import { createContext, use } from 'react';

const DoneContext = createContext(false);

/** Whether the last VAT return of the administration is closed and no other follows (B270), for what the screens say about a correction. */
export function VatReturnsDoneProvider({ done, children }: { done: boolean; children: React.ReactNode }) {
  return <DoneContext value={done}>{children}</DoneContext>;
}

/** Where the VAT of a correction goes, and what decides how it is declared (B251). Without a next return it always takes a supplement. */
export function CorrectionLimit() {
  return use(DoneContext)
    ? 'Je doet geen btw-aangifte meer, dus een correctie gaat altijd met een suppletie.'
    : 'De btw telt in het eerste kwartaal dat nog niet is afgesloten. Tot en met EUR 1.000 btw in totaal mag een correctie mee in de volgende aangifte; daarboven is een suppletie nodig.';
}

/** The same for the question whether a booking may become a correction. */
export function CorrectionFollows() {
  return use(DoneContext)
    ? 'Je doet geen btw-aangifte meer, dus de correctie gaat met een suppletie. Die maak je bij Periodes, onder het afgesloten kwartaal.'
    : 'De btw telt in het eerste kwartaal dat nog niet is afgesloten. Of de correctie mee kan in de volgende aangifte of dat er een suppletie nodig is, zie je bij het afsluiten van dat kwartaal: tot en met EUR 1.000 btw in totaal mag ze mee.';
}
