import { DEFAULT_PDF_TEMPLATE, PDF_TEMPLATES, parsePdfTemplate, pdfTemplateToStore, storedPdfTemplate } from './pdf-template.rules';

describe('pdf-template.rules', () => {
  it('knows the four designs, Classic first and the default', () => {
    expect(PDF_TEMPLATES).toEqual(['CLASSIC', 'MINIMAL', 'EXECUTIVE', 'ELEGANT']);
    expect(DEFAULT_PDF_TEMPLATE).toBe('CLASSIC');
  });

  it('reads a design in any case and with spaces', () => {
    expect(parsePdfTemplate('minimal')).toBe('MINIMAL');
    expect(parsePdfTemplate(' Executive ')).toBe('EXECUTIVE');
    expect(parsePdfTemplate('ELEGANT')).toBe('ELEGANT');
  });

  it('refuses anything else', () => {
    for (const v of ['', 'fancy', null, undefined, 3, {}, 'CLASSIC; DROP TABLE']) expect(parsePdfTemplate(v)).toBeNull();
  });

  it('reads a missing or unknown stored value as Classic', () => {
    expect(storedPdfTemplate(null)).toBe('CLASSIC');
    expect(storedPdfTemplate('old-design')).toBe('CLASSIC');
    expect(storedPdfTemplate('ELEGANT')).toBe('ELEGANT');
  });

  it('stores Classic as null and the others by name', () => {
    expect(pdfTemplateToStore('CLASSIC')).toBeNull();
    expect(pdfTemplateToStore('MINIMAL')).toBe('MINIMAL');
  });
});
