import { randomUUID } from 'node:crypto';
import { type ExtractionAnswer } from '../../src/core/purchase';
import { MOCK_ANSWER, mockExtractor, setExtractor } from '../../src/lib/extraction';

/** A small valid-looking PDF; `tag` makes the bytes (and so the sha256) unique. Invented content. */
export function pdfBytes(tag: string = randomUUID()): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`%PDF-1.4\n% ${tag}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`);
}

/** The mock answer with overrides (invented supplier data, never from fixtures/). */
export function answer(overrides: Partial<ExtractionAnswer> = {}): ExtractionAnswer {
  return { ...structuredClone(MOCK_ANSWER), ...overrides };
}

/** Every following extraction returns `raw` (anything, also invalid answers). */
export function extractorAnswers(raw: unknown): void {
  setExtractor(mockExtractor(raw));
}

/** Every following extraction fails with this error. */
export function extractorFails(message: string): void {
  setExtractor({
    model: 'mock',
    promptVersion: 'test',
    async extract() {
      throw new Error(message);
    },
  });
}
