import { describe, expect, it } from 'vitest';
import { closedServiceDateText, movedReversalText } from './purchase-reversal';

// B242: what a draft that replaces a reversed purchase says about its VAT.

const CLOSED = 'de btw van die periode is al afgesloten';

describe('what a draft that replaces a reversed document says', () => {
  it('where the reversal took the VAT from, and where this draft belongs', () => {
    const text = movedReversalText('2026-03-20', '2026-04-05');
    expect(text).toContain('waarvan de btw in het eerste kwartaal van 2026 staat');
    expect(text).toContain('uit de aangifte over het tweede kwartaal van 2026');
    expect(text).toContain('Geef dit concept daarom ook een factuurdatum in dat kwartaal');
    expect(text).toMatch(/hooguit EUR 1\.000.*suppletie/);
  });

  it('nothing when both are in the same quarter', () => {
    expect(movedReversalText('2026-03-20', '2026-03-31')).toBeNull();
    expect(movedReversalText('2025-02-01', '2026-02-01')).not.toBeNull();
  });
});

describe('a service whose VAT belongs on a delivery date in a closed quarter (B166)', () => {
  const text = (replaced: Parameters<typeof closedServiceDateText>[2]) => closedServiceDateText('2026-03-31', CLOSED, replaced);

  it('a new document: the VAT may have been reported already', () => {
    expect(text(null)).toMatch(/^De btw van deze dienst hoort bij de leverdatum 31-03-2026, en de btw van die periode is al afgesloten\. Is die btw al aangegeven, kies dan de code zonder btw\./);
  });

  it('after a reversal in a later quarter: the VAT goes back into that one', () => {
    const t = text({ vatDate: '2026-03-31', reversalVatDate: '2026-04-05' });
    expect(t).toMatch(/heeft de btw uit het tweede kwartaal van 2026 gehaald\. Maak de leverdatum leeg en geef dit concept een factuurdatum in dat kwartaal/);
    expect(t).toMatch(/Kies geen code zonder btw/);
    expect(t).not.toContain('al aangegeven');
  });

  it('after a reversal in the same quarter: the VAT is in no return any more, so it is a correction', () => {
    const t = text({ vatDate: '2026-03-31', reversalVatDate: '2026-03-31' });
    expect(t).toMatch(/Maak de leverdatum leeg: de btw gaat dan mee in de aangifte van de factuurdatum\. Dat mag als de correctie over het eerste kwartaal van 2026 in totaal hooguit EUR 1\.000 is\./);
    expect(t).toMatch(/Kies geen code zonder btw/);
    expect(t).not.toContain('al aangegeven');
  });
});
