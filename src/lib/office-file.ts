import { type OfficeType, detectOfficeType, isContentTypesPart, isMimetypePart } from '@/core/office-file';
import { ZipError, isZip, readZip } from './zip';

/** Enough for the list of parts of any document; nothing else is unpacked. */
const MAX_UNPACKED_BYTES = 1024 * 1024;
const MAX_PARTS = 10_000;

/** What kind of Office or OpenDocument file this is, 'macros' when it has those, and null for anything else. */
export function readOfficeType(bytes: Uint8Array): OfficeType | 'macros' | null {
  if (!isZip(bytes)) return null;
  const names: string[] = [];
  try {
    const parts = readZip(bytes, {
      maxFiles: MAX_PARTS,
      maxBytes: MAX_UNPACKED_BYTES,
      wanted: (name) => {
        names.push(name);
        return isContentTypesPart(name) || isMimetypePart(name);
      },
    }).map((p) => ({ name: p.name, text: new TextDecoder().decode(p.data) }));
    return detectOfficeType({
      names,
      contentTypes: parts.filter((p) => isContentTypesPart(p.name)).map((p) => p.text),
      mimetypes: parts.filter((p) => isMimetypePart(p.name)).map((p) => p.text),
    });
  } catch (e) {
    if (e instanceof ZipError) return null;
    throw e;
  }
}
