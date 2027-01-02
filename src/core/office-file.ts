/**
 * Recognizes an Excel, Word or OpenDocument file without macros, for the documents with a booking (B238). Such a file is
 * a zip whose parts say what it is, so the name of the file does not count.
 */

export type OfficeType =
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.oasis.opendocument.spreadsheet'
  | 'application/vnd.oasis.opendocument.text';

export const OFFICE_EXTENSIONS: Record<OfficeType, string> = {
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.text': 'odt',
};

/** What has to be read of the zip to decide. */
export interface OfficeParts {
  /** Of every part, also those that were not unpacked. */
  names: readonly string[];
  /** The text of each part named [Content_Types].xml. */
  contentTypes: readonly string[];
  /** The text of each part named mimetype. */
  mimetypes: readonly string[];
}

/** Part names in an Office file are the same in capitals. */
export const isContentTypesPart = (name: string) => name.toLowerCase() === '[content_types].xml';
export const isMimetypePart = (name: string) => name === 'mimetype';

/** The content type of the main part, and the file that makes it. A map, because the key comes from the file and can be the name of something that every object has. */
const MAIN_PARTS: ReadonlyMap<string, OfficeType> = new Map([
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
]);
const OPEN_DOCUMENT: readonly string[] = ['application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.text'] satisfies OfficeType[];

/** 'macros' for a file that has them; null for anything else than the four kinds. */
export function detectOfficeType({ names, contentTypes, mimetypes }: OfficeParts): OfficeType | 'macros' | null {
  if (contentTypes.length + mimetypes.length !== 1) return null;
  // A folder by itself holds nothing.
  const files = names.map((n) => n.replaceAll('\\', '/')).filter((n) => !n.endsWith('/'));
  if (mimetypes.length === 1) {
    const type = mimetypes[0]!.trim();
    if (!OPEN_DOCUMENT.includes(type)) return null;
    return files.some((n) => /^(basic|scripts)\//i.test(n)) ? 'macros' : (type as OfficeType);
  }
  const xml = contentTypes[0]!;
  const declared = [...xml.matchAll(/\bContentType\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => (m[1] ?? m[2])!.trim());
  if (declared.some((t) => /macro|vba/i.test(t)) || files.some((n) => /(^|\/)vba[^/]*$/i.test(n))) return 'macros';
  // No Office program writes a DTD, a comment or a reference here, and each could hide a type.
  if (xml.includes('<!') || declared.some((t) => t.includes('&'))) return null;
  const main = new Set(declared.flatMap((t) => MAIN_PARTS.get(t) ?? []));
  return main.size === 1 ? [...main][0]! : null;
}
