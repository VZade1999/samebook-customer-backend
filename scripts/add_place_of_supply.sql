-- Place of supply on quotations and invoices (8 Dec 2026).
--
-- The GST state code (2 digits, e.g. '27' = Maharashtra) that decided the
-- document's tax split: same state as the seller = CGST + SGST, another
-- state = IGST. It is what the person picked under "Place of supply", or else
-- the customer's address state, or else the state in the customer's GSTIN.
-- Printed on the PDF as "Place of Supply: Maharashtra (27)".
--
-- NULL on documents saved before this script (they keep their split).
-- The older place_of_supply_state_id column is left as it is (unused).
-- Only adds nullable columns, so it is safe to run more than once.

ALTER TABLE quotations ADD COLUMN IF NOT EXISTS place_of_supply_code CHAR(2) NULL AFTER place_of_supply_state_id;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS place_of_supply_code CHAR(2) NULL AFTER place_of_supply_state_id;
