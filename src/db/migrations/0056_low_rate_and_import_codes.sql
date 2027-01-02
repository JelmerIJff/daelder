-- Six standard VAT codes for administrations from before: reverse-charged purchases at 9% (B285), and import of goods with
-- a permit under article 23 at 21% and 9% (B286). New administrations get them with their VAT codes. An administration
-- that already has a code for the same rubric, rate and reverse charge, also an archived one, gets none beside it. A
-- service from outside the EU has the rubrics of such an import too, and a name can say anything, so a code in 4a is one
-- for services unless it is IINV or IINV9, as isImportCode in src/core/purchase.ts has it. A code of the user with the
-- same abbreviation stays what it is.
-- The VAT on an import is due when the goods come in (B286, Wet OB article 23 paragraph 2), so those two count on the
-- delivery date, which is the day of import.

INSERT INTO "vat_codes" ("administration_id", "code", "name", "direction", "rate_bps", "mechanism", "base_rubric", "vat_rubric", "deduction_rubric", "period_basis")
SELECT a."id", n."code", n."name", 'purchase', n."rate_bps", 'reverse_charge', n."rubric", n."rubric", '5b', n."period_basis"
  FROM "administrations" a
 CROSS JOIN (VALUES
   ('IVERL9', 'Inkoop, btw verlegd (binnenland) 9%', 900, '2a', 'invoice_date', false),
   ('IEUD9', 'Inkoop diensten EU, btw verlegd 9%', 900, '4b', 'delivery_date', false),
   ('IEUG9', 'Inkoop goederen EU 9%', 900, '4b', 'invoice_date', false),
   ('IBEUD9', 'Inkoop diensten buiten EU, btw verlegd 9%', 900, '4a', 'delivery_date', false),
   ('IINV', 'Invoer goederen buiten EU, vergunning artikel 23', 2100, '4a', 'delivery_date', true),
   ('IINV9', 'Invoer goederen buiten EU 9%, vergunning artikel 23', 900, '4a', 'delivery_date', true)
 ) AS n("code", "name", "rate_bps", "rubric", "period_basis", "is_import")
 WHERE NOT EXISTS (
   SELECT 1 FROM "vat_codes" c
    WHERE c."administration_id" = a."id" AND c."mechanism" = 'reverse_charge' AND c."base_rubric" = n."rubric" AND c."rate_bps" = n."rate_bps"
      AND (c."base_rubric" = '4a' AND c."code" IN ('IINV', 'IINV9')) = n."is_import"
 )
ON CONFLICT ("administration_id", "code") DO NOTHING;
