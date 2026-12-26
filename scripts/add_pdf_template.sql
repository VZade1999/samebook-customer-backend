-- Document design for PDFs.
--
-- companies.pdf_template   How the company's quotation, invoice and delivery challan
--                          PDFs look: NULL = Classic (the default, today's design),
--                          or MINIMAL / EXECUTIVE / ELEGANT. Chosen by an Admin on the
--                          Company page ("Document design"). It only changes the look
--                          of the PDFs; no document data changes.
--
-- Safe to run more than once. The backend keeps this column out of its normal company
-- queries, so deploying before or after this script both work (until it runs, every
-- company simply prints Classic).

DROP PROCEDURE IF EXISTS samebook_pdf_template;
DELIMITER //
CREATE PROCEDURE samebook_pdf_template()
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'companies' AND COLUMN_NAME = 'pdf_template') THEN
    ALTER TABLE companies ADD COLUMN pdf_template VARCHAR(20) NULL DEFAULT NULL;
  END IF;
END //
DELIMITER ;
CALL samebook_pdf_template();
DROP PROCEDURE samebook_pdf_template;
