import '../helpers/storage';
import { describe, expect, it } from 'vitest';
import { bookBankTransaction, confirmRuleProposals, countProposals, createBookingRule, getBankTransaction, importBankFile, listBankTransactions, listBookingRules, updateBookingRule } from '../../src/services/bank';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { getIcpList } from '../../src/services/reports';
import { listVatCodes, updateVatCode } from '../../src/services/vat-codes';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { germanCustomer } from '../helpers/sales';

// B245: a sale that is reported per customer needs an invoice, so its VAT code is refused in a direct booking and in a
// booking rule. Invented data only.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const REFUSED = /btw-id van de klant.*Maak een verkoopfactuur.*koppel de transactie daaraan/;
const REFUSED_OUT = /btw-id van de klant.*Maak een creditfactuur voor deze klant en koppel de transactie daaraan/;

async function received(name: string, amounts = [100_000]) {
  const T = await createTenant(name);
  await importBankFile(T.ctx, { filename: 'ing.csv', bytes: ingCsv('NL13TEST0123456789', amounts.map((amountCents, i) => ({ date: `2026-05-0${i + 1}`, amountCents, name: 'Kunde GmbH' }))) });
  return { T, ids: (await listBankTransactions(T.ctx, { status: 'unprocessed' })).items.map((t) => t.id) };
}
const direct = async (T: Tenant, account: string, code: string) => ({ type: 'direct' as const, ledgerAccountId: await accountId(T.administrationId, account), vatCodeId: await vatCodeId(T.administrationId, code) });
const rule = async (T: Tenant, code: string | null) => ({ name: 'Duitse klant', matchField: 'counterparty_name' as const, matchValue: 'Kunde', ledgerAccountId: await accountId(T.administrationId, '8000'), vatCodeId: code && (await vatCodeId(T.administrationId, code)) });

/** A rule as it could be made before the code was refused. */
async function oldRule(T: Tenant) {
  const r = await createBookingRule(T.ctx, await rule(T, null));
  await asOwner('update booking_rules set vat_code_id = $1 where id = $2', [await vatCodeId(T.administrationId, 'VEUD'), r.id]);
  return r.id;
}

describe('a direct booking', () => {
  it.each(['VEUD', 'VVERL'])('with %s is refused, says what to do and books nothing', async (code) => {
    const { T, ids } = await received(`Direct ${code}`);
    await expect(bookBankTransaction(T.ctx, { id: ids[0]!, booking: await direct(T, '8000', code) })).rejects.toMatchObject({ code: 'validation', message: expect.stringMatching(REFUSED) });
    expect(await getBankTransaction(T.ctx, ids[0]!)).toMatchObject({ status: 'unprocessed', journalEntryId: null });
    expect((await bookBankTransaction(T.ctx, { id: ids[0]!, booking: await direct(T, '8000', 'V21') })).status).toBe('processed');
  });

  it('of money that goes back to such a customer names a credit invoice, also in the proposal of a rule from before', async () => {
    const { T, ids } = await received('Direct VEUD terug', [-10_000]);
    await expect(bookBankTransaction(T.ctx, { id: ids[0]!, booking: await direct(T, '8000', 'VEUD') })).rejects.toMatchObject({ code: 'validation', message: expect.stringMatching(REFUSED_OUT) });
    expect(await getBankTransaction(T.ctx, ids[0]!)).toMatchObject({ status: 'unprocessed', journalEntryId: null });
    await oldRule(T);
    expect((await getBankTransaction(T.ctx, ids[0]!)).ruleProposal).toMatchObject({ refusal: expect.stringMatching(REFUSED_OUT) });
    await expect(createBookingRule(T.ctx, { ...(await rule(T, 'VEUD')), direction: 'out' })).rejects.toThrow(REFUSED_OUT);
  });

  it('of a service from abroad stays, with the VAT in the quarter of the payment, and says so', async () => {
    const { T, ids } = await received('Direct IEUD', [-10_000, -10_000]);
    for (const [i, code, rubrics] of [[0, 'IEUD', '4b en 5b'], [1, 'IBEUD', '4a en 5b']] as const) {
      const booked = await bookBankTransaction(T.ctx, { id: ids[i]!, booking: await direct(T, '4200', code) });
      expect(booked.warnings).toEqual([{ code: 'vat_without_document', message: expect.stringMatching(new RegExp(`rubriek ${rubrics}.*kwartaal van de betaling.*Inkoop met de leverdatum`)) }]);
      const entry = await asOwner<{ vat_date: string }>('select vat_date::text from journal_entries where id = $1', [booked.journalEntryId]);
      expect(entry.rows).toEqual([{ vat_date: `2026-05-0${i + 1}` }]);
    }
  });
});

it('names the way for an invoice that was made outside the app: suspense account, then a manual entry with the customer', async () => {
  const { T, ids } = await received('Factuur buiten Daelder', [100_000]);
  await expect(bookBankTransaction(T.ctx, { id: ids[0]!, booking: await direct(T, '8000', 'VEUD') })).rejects.toThrow(
    'Is de factuur buiten Daelder gemaakt, boek de ontvangst dan op Vraagposten en maak een memoriaalboeking van Vraagposten naar de omzetrekening, met deze btw-code, de klant en de datum van de levering of dienst.',
  );
  // That way works, and the ICP return has the customer.
  await bookBankTransaction(T.ctx, { id: ids[0]!, booking: { type: 'direct', ledgerAccountId: await accountId(T.administrationId, '1190'), vatCodeId: null } });
  const customer = await germanCustomer(T.ctx);
  const entry = await createManualEntryDraft(T.ctx, { date: '2026-04-28', description: 'Dienst', lines: [{ ledgerAccountId: await accountId(T.administrationId, '1190'), amountCents: 100_000 }, { ledgerAccountId: await accountId(T.administrationId, '8000'), amountCents: -100_000, vatCodeId: await vatCodeId(T.administrationId, 'VEUD'), contactId: customer.id }] });
  await postManualEntry(T.ctx, { id: entry.id });
  expect((await getIcpList(T.ctx, { year: 2026, quarter: 2 })).items.map((i) => [i.vatId, i.servicesCents])).toEqual([['DE123456789', 100_000]]);
});

describe('a booking rule', () => {
  it('cannot be made with such a code or changed to it', async () => {
    const T = await createTenant('Regel geweigerd');
    await expect(createBookingRule(T.ctx, await rule(T, 'VEUD'))).rejects.toThrow(REFUSED);
    expect((await listBookingRules(T.ctx)).items).toEqual([]);
    const made = await createBookingRule(T.ctx, await rule(T, 'V21'));
    const vatCode = await vatCodeId(T.administrationId, 'VVERL');
    await expect(updateBookingRule(T.ctx, { id: made.id, vatCodeId: vatCode })).rejects.toThrow(REFUSED);
    // Also not when the rule is off, or is switched off at the same time.
    await expect(updateBookingRule(T.ctx, { id: made.id, vatCodeId: vatCode, isActive: false })).rejects.toThrow(REFUSED);
    expect((await listBookingRules(T.ctx)).items).toEqual([made]);
  });

  it('from before still matches, says why it cannot be booked, and books nothing', async () => {
    const { T, ids } = await received('Oude regel');
    const id = await oldRule(T);
    const [t] = (await listBankTransactions(T.ctx, { status: 'unprocessed' })).items;
    expect(t!.ruleProposal).toMatchObject({ ruleId: id, refusal: expect.stringMatching(REFUSED) });
    expect((await getBankTransaction(T.ctx, ids[0]!)).ruleProposal).toEqual(t!.ruleProposal);
    expect([...(await countProposals(T.ctx))!.values()]).toEqual([]);
    expect(await confirmRuleProposals(T.ctx)).toEqual({ booked: [], failed: [{ id: ids[0], message: expect.stringMatching(REFUSED) }] });
  });

  it('from before can be switched off or get another code, and is not changed otherwise', async () => {
    const { T } = await received('Oude regel uit');
    const id = await oldRule(T);
    await expect(updateBookingRule(T.ctx, { id, name: 'Andere naam' })).rejects.toThrow(REFUSED);
    expect(await updateBookingRule(T.ctx, { id, isActive: false })).toMatchObject({ isActive: false, vatCodeId: await vatCodeId(T.administrationId, 'VEUD') });
    await expect(updateBookingRule(T.ctx, { id, isActive: true })).rejects.toThrow(REFUSED);
    expect(await updateBookingRule(T.ctx, { id, isActive: true, vatCodeId: await vatCodeId(T.administrationId, 'V21') })).toMatchObject({ isActive: true });
    const [t] = (await listBankTransactions(T.ctx, { status: 'unprocessed' })).items;
    expect(t!.ruleProposal).not.toHaveProperty('refusal');
  });
});

describe('an archived code (B298)', () => {
  const archive = async (T: Tenant, code: string) => updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, code), archived: true });
  const IN_RULE = 'Boekingsregel "Duitse klant" gebruikt btw-code V21, en die is gearchiveerd. Kies bij de boekingsregel een andere btw-code.';
  const GIVEN = 'Btw-code V21 is gearchiveerd. Kies een andere btw-code.';

  it('in a rule gives a proposal that says so and is not booked with the others', async () => {
    const { T, ids } = await received('Regel archief');
    const made = await createBookingRule(T.ctx, await rule(T, 'V21'));
    expect([...(await countProposals(T.ctx))!.values()]).toEqual([1]);
    await archive(T, 'V21');
    const [t] = (await listBankTransactions(T.ctx, { status: 'unprocessed' })).items;
    expect(t!.ruleProposal).toMatchObject({ ruleId: made.id, refusal: IN_RULE });
    expect((await getBankTransaction(T.ctx, ids[0]!)).ruleProposal).toEqual(t!.ruleProposal);
    expect([...(await countProposals(T.ctx))!.values()]).toEqual([]);
    expect(await confirmRuleProposals(T.ctx)).toEqual({ booked: [], failed: [{ id: ids[0], message: IN_RULE }] });
    await updateBookingRule(T.ctx, { id: made.id, vatCodeId: await vatCodeId(T.administrationId, 'V9') });
    expect((await confirmRuleProposals(T.ctx)).booked).toHaveLength(1);
  });

  it('is named when a booking has it, also on one line of a divided booking', async () => {
    const { T, ids } = await received('Direct archief');
    await archive(T, 'V21');
    const on = await direct(T, '8000', 'V21');
    await expect(bookBankTransaction(T.ctx, { id: ids[0]!, booking: on })).rejects.toMatchObject({ code: 'validation', message: GIVEN });
    const half = { ledgerAccountId: on.ledgerAccountId, vatCodeId: on.vatCodeId, amountCents: 50_000 };
    await expect(bookBankTransaction(T.ctx, { id: ids[0]!, booking: { type: 'split', lines: [{ ...half, vatCodeId: null }, half] } })).rejects.toThrow('V21 is gearchiveerd');
    expect(await getBankTransaction(T.ctx, ids[0]!)).toMatchObject({ status: 'unprocessed', journalEntryId: null });
  });

  it('that a rule has stays when the rule changes, and cannot be chosen anew', async () => {
    const T = await createTenant('Regel archief wijzigen');
    const made = await createBookingRule(T.ctx, await rule(T, 'V21'));
    const other = await createBookingRule(T.ctx, { ...(await rule(T, 'V9')), name: 'Andere' });
    await archive(T, 'V21');
    const v21 = await vatCodeId(T.administrationId, 'V21');
    expect(await updateBookingRule(T.ctx, { id: made.id, name: 'Kunde', priority: 5, matchValue: 'GmbH', direction: 'in' })).toMatchObject({ name: 'Kunde', priority: 5, matchValue: 'GmbH', vatCodeId: v21 });
    expect(await updateBookingRule(T.ctx, { id: made.id, isActive: false })).toMatchObject({ isActive: false, vatCodeId: v21 });
    // As the screen sends it: every field, with the code it has.
    expect(await updateBookingRule(T.ctx, { id: made.id, isActive: true, vatCodeId: v21 })).toMatchObject({ isActive: true, vatCodeId: v21 });
    await expect(createBookingRule(T.ctx, await rule(T, 'V21'))).rejects.toMatchObject({ message: GIVEN });
    await expect(updateBookingRule(T.ctx, { id: other.id, vatCodeId: v21 })).rejects.toMatchObject({ message: GIVEN });
    await expect(updateBookingRule(T.ctx, { id: other.id, vatCodeId: v21, isActive: false })).rejects.toMatchObject({ message: GIVEN });
    await archive(T, 'V9');
    await expect(updateBookingRule(T.ctx, { id: made.id, vatCodeId: await vatCodeId(T.administrationId, 'V9') })).rejects.toThrow('V9 is gearchiveerd');
    await updateBookingRule(T.ctx, { id: made.id, vatCodeId: null });
    await expect(updateBookingRule(T.ctx, { id: made.id, vatCodeId: v21 })).rejects.toMatchObject({ message: GIVEN });
  });
});

it('the standard list still has the codes, for invoices', async () => {
  const T = await createTenant('Codes blijven');
  expect((await listVatCodes(T.ctx)).items.map((c) => c.code)).toEqual(expect.arrayContaining(['VEUD', 'VVERL']));
});
