// "Document design" — how the company's quotation, invoice and delivery
// challan PDFs look. A company setting that only changes the look of the
// PDFs (made in the browser); nothing about the documents themselves.
//
//   CLASSIC    Soft colour band and rounded cards (the default)
//   MINIMAL    Clean lines and white space
//   EXECUTIVE  A dark letterhead with the key facts in it
//   ELEGANT    Centred letterhead, fine double rules and a page border

export const PDF_TEMPLATES = ['CLASSIC', 'MINIMAL', 'EXECUTIVE', 'ELEGANT'] as const;
export type PdfTemplate = (typeof PDF_TEMPLATES)[number];
export const DEFAULT_PDF_TEMPLATE: PdfTemplate = 'CLASSIC';

/** A known design, or null for anything else. */
export const parsePdfTemplate = (v: unknown): PdfTemplate | null => {
  const s = String(v ?? '').trim().toUpperCase();
  return (PDF_TEMPLATES as readonly string[]).includes(s) ? (s as PdfTemplate) : null;
};

/** The setting as stored: never chosen (null) or unknown reads as Classic. */
export const storedPdfTemplate = (v: unknown): PdfTemplate => parsePdfTemplate(v) ?? DEFAULT_PDF_TEMPLATE;

/** What is saved: Classic is stored as null, so "never chosen" and "chose the default" read the same. */
export const pdfTemplateToStore = (t: PdfTemplate): PdfTemplate | null => (t === DEFAULT_PDF_TEMPLATE ? null : t);
