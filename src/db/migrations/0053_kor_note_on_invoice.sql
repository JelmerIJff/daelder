-- Whether an invoice without VAT for a return says that the exemption of the small businesses scheme applies (B274).
-- Off for every administration that is there; the first setup turns it on with the scheme, and the owner in the settings.

ALTER TABLE administrations ADD COLUMN kor_note_on_invoice boolean NOT NULL DEFAULT false;
