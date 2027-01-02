import { randomUUID } from 'node:crypto';
import { createZip } from '../../src/lib/zip';

// Small Office and OpenDocument files with made-up content: the parts that say what the file is, and one with text.

const TYPES = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
};
export const OFFICE_MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odt: 'application/vnd.oasis.opendocument.text',
};
export type OfficeKind = keyof typeof OFFICE_MIME;

/** `extra`: parts next to the usual ones, by name. */
export function officeFile(kind: OfficeKind, extra: Record<string, string | Uint8Array> = {}, tag: string = randomUUID()): Uint8Array<ArrayBuffer> {
  const own: Record<string, string> =
    kind === 'ods' || kind === 'odt'
      ? { mimetype: OFFICE_MIME[kind], 'content.xml': `<text>${tag}</text>`, 'META-INF/manifest.xml': '<manifest/>' }
      : {
          '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/main.xml" ContentType="${TYPES[kind]}"/></Types>`,
          '_rels/.rels': '<Relationships/>',
          'main.xml': `<text>${tag}</text>`,
        };
  return new Uint8Array(createZip(Object.entries({ ...own, ...extra }).map(([name, data]) => ({ name, data: typeof data === 'string' ? Buffer.from(data) : data }))));
}
