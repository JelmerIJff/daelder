import { type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { type LegalFormProfile } from '@/core/legal-form-profiles';
import { MAX_DOCUMENT_LINE_COUNT } from '@/core/postings';
import { type Ctx, ServiceError } from '@/services/context';
import { removeEntryDocument } from '@/services/entry-documents';
import {
  DuplicatePurchaseError,
  bookPurchaseDocument,
  getPurchaseDocument,
  listPurchaseDocuments,
  purchaseDocumentSchema,
  purchaseDocumentSummarySchema,
  registerPrivatePayment,
  requestDocumentUpload,
  reversePrivatePayment,
  reversePurchaseDocument,
  updatePurchaseDocumentDraft,
  uploadPurchaseDocument,
} from '@/services/purchases';
import { page, readOnly, run, vatCorrectionArg } from './server';

/**
 * Phase 4 tools (PLAN.md 8): receipts and purchase invoices. An upload is read by the extraction
 * and becomes a draft with a proposal; only book_purchase_document books it. Deleting a draft is
 * not available via MCP.
 */

const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const idempotencyKey = z.string().min(1).max(200).describe('Unieke sleutel per bedoelde wijziging; dezelfde sleutel met dezelfde invoer geeft hetzelfde antwoord.');
const uuid = z.uuid();

/** 5 MB of bytes is at most this much base64. */
const MAX_INLINE_BASE64 = Math.ceil((5 * 1024 * 1024) / 3) * 4;

function requireWrite(ctx: Ctx) {
  if (!ctx.scopes?.includes('write')) throw new ServiceError('forbidden', 'insufficient_scope: deze tool vereist de scope write.');
}

const uploadResult = purchaseDocumentSchema.extend({ duplicate: z.boolean() });

const lineInput = z
  .object({
    description: z.string().max(2000).optional(),
    ledger_account_id: uuid.describe('Kosten- of activarekening (list_ledger_accounts).'),
    vat_code_id: uuid.optional().describe('Btw-code voor inkoop (list_vat_codes, direction purchase). Verplicht, behalve in een administratie zonder btw-aangifte: laat hem daar weg en geef bedragen inclusief btw. Bij invoer met een vergunning artikel 23 (IINV of IINV9) gaat de btw over de douanewaarde op de invoeraangifte, met de invoerrechten en de kosten tot de plaats van bestemming. Is dat meer dan de factuur, voeg dan een regel toe met het verschil en dezelfde code, en een regel met hetzelfde bedrag negatief en de code IGEEN: zo blijft wat de leverancier krijgt het bedrag van de factuur.'),
    amount_cents: z.number().int().optional().describe('Bedrag exclusief btw in eurocent (zonder btw-aangifte: inclusief btw). Verplicht bij valuta EUR.'),
    foreign_amount_cents: z.number().int().optional().describe('Bedrag exclusief btw in centen van de valuta van het stuk, alleen bij vreemde valuta (zonder btw-aangifte: inclusief btw).'),
    vat_cents: z.number().int().nullable().optional().describe('Btw zoals op het stuk in eurocent; weglaten om te berekenen. Alleen bij berekende btw.'),
    document_line_count: z
      .number()
      .int()
      .min(1)
      .max(MAX_DOCUMENT_LINE_COUNT)
      .optional()
      .describe('Voor hoeveel regels van het stuk deze regel staat, standaard 1. Alleen nodig als de leverancier de btw per regel afrondt en de waarschuwing totals_mismatch daarom verschijnt: het btw-bedrag mag per regel van het stuk ruim een halve cent afwijken van de berekende btw (0,605 cent bij 21%, minstens 1 cent). Tel de regels op het stuk; gebruik dit niet om een verkeerd gelezen btw-bedrag te laten passen.'),
  })
  .strict();

export function registerPurchaseTools(server: McpServer, ctx: Ctx, { words, hasPartners, advancesAccount }: LegalFormProfile): void {
  // ===== Read =====
  server.registerTool(
    'list_purchase_documents',
    {
      title: 'Inkoopstukken',
      description: 'Bonnen en inkoopfacturen, nieuwste eerst, met status (draft, booked, reversed), totaal en openstaand bedrag. openCents negatief op een betaalde factuur is een tegoed bij de leverancier.',
      inputSchema: z
        .object({
          limit: z.number().int().min(1).max(100).default(100).describe('Maximaal aantal resultaten (1-100).'),
          cursor: z.string().max(200).optional().describe('nextCursor van de vorige pagina.'),
          status: z.enum(['draft', 'booked', 'reversed']).optional(),
        })
        .strict(),
      outputSchema: page(purchaseDocumentSummarySchema),
      annotations: readOnly,
    },
    (a) => run(() => listPurchaseDocuments(ctx, { limit: a.limit, cursor: a.cursor, status: a.status })),
  );

  server.registerTool(
    'get_purchase_document',
    {
      title: 'Inkoopstuk',
      description: 'Een inkoopstuk met regels, het voorstel van de extractie (leverancier zoals gelezen), waarschuwingen en de journaalpost. vatRateNote zegt bij verlegde btw dat er met 21% is gerekend, en welke btw-code er is als in Nederland 9% geldt. correctsQuarter zegt bij een concept op welke al afgesloten btw-aangifte het een correctie wordt als je het nu boekt: leg dat voor aan de gebruiker voordat je boekt met vat_correction. reversal zegt hetzelfde over tegenboeken, of waarom dat niet meer kan, en reversalCorrectsQuarter bij een tegengeboekt stuk op welke aangifte dat een correctie is.',
      inputSchema: z.object({ id: uuid }).strict(),
      outputSchema: purchaseDocumentSchema,
      annotations: readOnly,
    },
    (a) => run(() => getPurchaseDocument(ctx, a.id)),
  );

  // ===== Write =====
  server.registerTool(
    'request_document_upload',
    {
      title: 'Upload-URL aanvragen',
      description:
        'Geeft een eenmalige upload-URL (15 minuten geldig). Zonder manual_entry_id en bank_transaction_id is die voor een bon of inkoopfactuur groter dan 5 MB, en is het resultaat van de upload een concept, zoals bij upload_purchase_document. Met een van de twee komt het bestand als stuk bij die memoriaalboeking of banktransactie, bijvoorbeeld een contract, een brief of een berekening. Dat mag behalve een pdf, foto of xml ook een xlsx, docx, ods of odt zonder macro\'s zijn. Het wordt niet uitgelezen en er wordt niets geboekt. Dat kan altijd, ook als er al is geboekt of de periode is afgesloten.',
      inputSchema: z
        .object({
          manual_entry_id: uuid.optional().describe('De memoriaalboeking waar het stuk bij hoort, concept of definitief.'),
          bank_transaction_id: uuid.optional().describe('De banktransactie waar het stuk bij hoort, geboekt of niet.'),
          idempotency_key: idempotencyKey,
        })
        .strict(),
      outputSchema: z.object({ uploadUrl: z.url(), method: z.literal('POST'), expiresAt: z.string(), instructions: z.string() }),
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        if (a.manual_entry_id && a.bank_transaction_id) throw new ServiceError('validation', 'Geef manual_entry_id of bank_transaction_id, niet allebei.');
        const target = a.manual_entry_id ? { manualEntryId: a.manual_entry_id } : a.bank_transaction_id ? { bankTransactionId: a.bank_transaction_id } : undefined;
        return requestDocumentUpload(ctx, { idempotencyKey: a.idempotency_key, target });
      }),
  );

  server.registerTool(
    'remove_entry_document',
    {
      title: 'Stuk weghalen bij een boeking',
      description:
        'Haalt een stuk weg bij een memoriaalboeking of banktransactie (id uit documents in get_manual_entry of get_bank_transaction). Alleen zolang er niets mee is geboekt: de memoriaalboeking is nog een concept, of de transactie is nooit geboekt. Het bestand zelf blijft bewaard.',
      inputSchema: z.object({ id: uuid.describe('Het id van het stuk bij de boeking, niet het documentId.'), idempotency_key: idempotencyKey }).strict(),
      outputSchema: z.object({ id: z.uuid() }),
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        return removeEntryDocument(ctx, { id: a.id, idempotencyKey: a.idempotency_key });
      }),
  );

  server.registerTool(
    'upload_purchase_document',
    {
      title: 'Bon of inkoopfactuur uploaden',
      description:
        'Uploadt een pdf, foto (jpeg, png, webp, heic) of e-factuur (UBL, xml); base64, tot 5 MB. De app leest het stuk uit en maakt een concept met een voorstel: leverancier, datum, regels met kostenrekening en btw-code. Bij verlegde btw is dat de code voor 21%; vatRateNote noemt de code voor 9%. Is extraction null, of extraction.totalCents null, dan kon de app het stuk niet of niet helemaal lezen: vul de rest aan met update_purchase_document_draft. Er wordt niets geboekt; controleer het voorstel en boek met book_purchase_document. Hetzelfde bestand opnieuw geeft hetzelfde concept (duplicate: true).',
      inputSchema: z
        .object({
          filename: z.string().min(1).max(255),
          content_base64: z.string().min(16).max(MAX_INLINE_BASE64).describe('De bytes van het bestand als base64.'),
          idempotency_key: idempotencyKey,
        })
        .strict(),
      outputSchema: uploadResult,
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(a.content_base64)) throw new ServiceError('validation', 'content_base64 is geen geldige base64.');
        return uploadPurchaseDocument(ctx, { filename: a.filename, bytes: new Uint8Array(Buffer.from(a.content_base64, 'base64')), idempotencyKey: a.idempotency_key });
      }),
  );

  server.registerTool(
    'update_purchase_document_draft',
    {
      title: 'Inkoopconcept wijzigen',
      description:
        'Wijzigt een concept: leverancier (contact_id, of new_supplier om hem aan te maken), gegevens van het stuk, valuta en koers, en regels (lines vervangt alle regels). Een nieuw gekozen leverancier brengt zijn onthouden kostenrekening en btw-code mee. Gaat invoice_date over vatExemptFrom (get_administration) heen, dan worden de regels opnieuw voorgesteld, met of zonder btw, zolang ze niet zijn aangepast. Geef anders de waarschuwing lines_without_vat door aan de gebruiker.',
      inputSchema: z
        .object({
          id: uuid,
          contact_id: uuid.nullable().optional(),
          new_supplier: z
            .object({
              company_name: z.string().min(1).max(200),
              vat_id: z.string().max(20).nullable().optional(),
              kvk_number: z.string().max(8).nullable().optional(),
              country_code: z.string().regex(/^[A-Z]{2}$/).optional().describe('Landcode van twee letters. Weglaten betekent NL. Bij btw verlegd hangt de btw-code ervan af: vraag het land aan de gebruiker als de waarschuwing supplier_country_unknown er staat.'),
            })
            .strict()
            .optional(),
          invoice_number: z.string().max(100).nullable().optional(),
          invoice_date: z.iso.date().nullable().optional(),
          delivery_date: z.iso.date().nullable().optional().describe('Bij een dienst uit het buitenland valt de btw in het kwartaal van deze datum. Bij invoer met een vergunning artikel 23 (btw-code IINV of IINV9): de dag van invoer, de datum op het invoerdocument. Zonder leverdatum telt de factuurdatum.'),
          due_date: z.iso.date().nullable().optional(),
          description: z.string().max(500).nullable().optional(),
          currency: z.string().regex(/^[A-Z]{3}$/).optional().describe('ISO 4217, standaard EUR.'),
          fx_rate_e6: z.number().int().positive().nullable().optional().describe('Eenheden vreemde valuta per euro maal 10^6 (ECB-notering): USD 1,0850 = 1085000.'),
          lines: z.array(lineInput).max(100).optional(),
          idempotency_key: idempotencyKey,
        })
        .strict(),
      outputSchema: purchaseDocumentSchema,
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        return updatePurchaseDocumentDraft(ctx, {
          id: a.id,
          contactId: a.contact_id,
          newSupplier: a.new_supplier
            ? { companyName: a.new_supplier.company_name, vatId: a.new_supplier.vat_id, kvkNumber: a.new_supplier.kvk_number, countryCode: a.new_supplier.country_code }
            : undefined,
          invoiceNumber: a.invoice_number,
          invoiceDate: a.invoice_date,
          deliveryDate: a.delivery_date,
          dueDate: a.due_date,
          description: a.description,
          currency: a.currency,
          fxRateE6: a.fx_rate_e6,
          lines: a.lines?.map((l) => ({
            description: l.description,
            ledgerAccountId: l.ledger_account_id,
            vatCodeId: l.vat_code_id,
            amountCents: l.amount_cents,
            foreignAmountCents: l.foreign_amount_cents,
            vatCents: l.vat_cents,
            documentLineCount: l.document_line_count,
          })),
          idempotencyKey: a.idempotency_key,
        });
      }),
  );

  server.registerTool(
    'book_purchase_document',
    {
      title: 'Inkoopstuk boeken',
      description: 'Boekt een gecontroleerd concept: journaalpost op kosten, btw en crediteuren. De leverancier onthoudt de kostenrekening en btw-code. Corrigeren kan daarna alleen met reverse_purchase_document. Is hetzelfde factuurnummer van deze leverancier al geboekt, of is de bankbetaling al rechtstreeks als kosten geboekt, dan weigert de tool met een verwijzing naar dat stuk of die transactie: leg dat eerst voor aan de gebruiker. Hoort de btw in een kwartaal waarvan de aangifte al is afgesloten, dan weigert de tool ook en vraagt ze vat_correction. correctsQuarter van het concept noemt dat kwartaal vooraf.',
      inputSchema: z
        .object({
          id: uuid,
          vat_correction: vatCorrectionArg,
          confirm_duplicate: z
            .boolean()
            .optional()
            .describe('Alleen true na een weigering wegens een dubbel factuurnummer of een al geboekte betaling, en alleen als de gebruiker heeft bevestigd dat het echt iets anders is of dat het stuk volgens de melding toch geboekt moet worden. Wordt vastgelegd in het auditlog.'),
          idempotency_key: idempotencyKey,
        })
        .strict(),
      outputSchema: purchaseDocumentSchema,
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        return bookPurchaseDocument(ctx, { id: a.id, confirmDuplicate: a.confirm_duplicate, vatCorrection: a.vat_correction, idempotencyKey: a.idempotency_key }).catch((e: unknown) => {
          if (!(e instanceof DuplicatePurchaseError)) throw e;
          const ids = e.duplicates.map((w) => w.purchaseDocumentId ?? `banktransactie ${w.bankTransactionId}`).join(', ');
          throw new ServiceError(e.code, `${e.message} Niet geboekt. Al geboekt als: ${ids}. Vraag de gebruiker of dit iets anders is, of dat het stuk volgens deze melding toch geboekt moet worden; boek het alleen na bevestiging met confirm_duplicate: true.`);
        });
      }),
  );

  server.registerTool(
    'register_private_payment',
    {
      title: words.privatePaid,
      description: words.mcp.privatePayment,
      inputSchema: z.object({ id: uuid, date: z.iso.date().optional().describe('Betaaldatum, standaard de datum van het stuk.'), ...(hasPartners ? { partner_id: uuid.describe('De vennoot die betaalde (list_partners).') } : {}), ...(advancesAccount ? { contact_id: uuid.describe('Wie het voorschoot (list_contacts). Bestaat de persoon nog niet, maak die dan met create_contact.') } : {}), idempotency_key: idempotencyKey }).strict(),
      outputSchema: purchaseDocumentSchema,
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        return registerPrivatePayment(ctx, { id: a.id, date: a.date, partnerId: (a as { partner_id?: string }).partner_id, contactId: (a as { contact_id?: string }).contact_id, idempotencyKey: a.idempotency_key });
      }),
  );

  server.registerTool(
    'reverse_private_payment',
    {
      title: `${words.privatePaid} terugdraaien`,
      description: `Boekt '${words.privatePaid}' van een inkoopstuk tegen op de opgegeven datum (in een open periode), bijvoorbeeld als het bij het verkeerde stuk is geklikt. Het stuk staat daarna weer open.`,
      inputSchema: z.object({ id: uuid, date: z.iso.date(), idempotency_key: idempotencyKey }).strict(),
      outputSchema: purchaseDocumentSchema,
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        return reversePrivatePayment(ctx, { id: a.id, date: a.date, idempotencyKey: a.idempotency_key });
      }),
  );

  server.registerTool(
    'reverse_purchase_document',
    {
      title: 'Inkoopstuk tegenboeken',
      description:
        'Boekt een geboekt inkoopstuk tegen en geeft het nieuwe concept terug dat het vervangt. De btw gaat uit het kwartaal waarin ze staat: de tegenboeking krijgt de btw-datum van het stuk, ook als ze zelf een latere datum heeft. Is de aangifte over dat kwartaal al afgesloten, dan weigert de tool en vraagt ze vat_correction: de tegenboeking wordt dan een correctie op die aangifte. get_purchase_document zegt vooraf in reversal wat er gebeurt: leg een notice daar eerst voor aan de gebruiker. Een (deels) betaald stuk wordt geweigerd.',
      inputSchema: z
        .object({
          id: uuid,
          date: z.iso.date().optional().describe('Datum van de tegenboeking, in een open periode en niet voor de datum van de boeking. Weglaten: reversal.date uit get_purchase_document.'),
          vat_correction: vatCorrectionArg,
          idempotency_key: idempotencyKey,
        })
        .strict(),
      outputSchema: purchaseDocumentSchema,
      annotations: write,
    },
    (a) =>
      run(() => {
        requireWrite(ctx);
        return reversePurchaseDocument(ctx, { id: a.id, date: a.date, vatCorrection: a.vat_correction, idempotencyKey: a.idempotency_key });
      }),
  );
}
