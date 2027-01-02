import { describe, expect, it } from 'vitest';
import { type OfficeParts, detectOfficeType } from './office-file';

const MAIN = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
};
const types = (...contentTypes: string[]) =>
  `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>${contentTypes.map((t, n) => `<Override PartName="/part${n}.xml" ContentType="${t}"/>`).join('')}</Types>`;
const office = (contentTypes: string | string[], ...names: string[]): OfficeParts => ({ names: ['[Content_Types].xml', '_rels/.rels', ...names], contentTypes: [contentTypes].flat(), mimetypes: [] });
const open = (mimetype: string | string[], ...names: string[]): OfficeParts => ({ names: ['mimetype', 'content.xml', 'META-INF/manifest.xml', ...names], contentTypes: [], mimetypes: [mimetype].flat() });
const [ODS, ODT] = ['application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.text'];

describe('detectOfficeType', () => {
  it('knows each kind by what its parts say', () => {
    expect(detectOfficeType(office(types(MAIN.xlsx, 'application/vnd.openxmlformats-officedocument.theme+xml'), 'xl/workbook.xml'))).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(detectOfficeType(office(types(MAIN.docx), 'word/document.xml'))).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(detectOfficeType(office(types(MAIN.docx).replaceAll('"', "'")))).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(detectOfficeType(open(ODS))).toBe(ODS);
    expect(detectOfficeType(open(`${ODT}\n`))).toBe(ODT);
  });

  it.each([
    ['a workbook with macros', office(types('application/vnd.ms-excel.sheet.macroEnabled.main+xml'))],
    ['a document with macros', office(types('application/vnd.ms-word.document.macroEnabled.main+xml'))],
    ['a binary workbook', office(types('application/vnd.ms-excel.sheet.binary.macroEnabled.main'))],
    ['a macro content type next to a plain one', office(types(MAIN.xlsx, 'application/vnd.ms-office.vbaProject'))],
    ['a sheet with Excel 4 macros', office(types(MAIN.xlsx, 'application/vnd.ms-excel.macrosheet+xml'))],
    ['a macro part that no content type names', office(types(MAIN.docx), 'word/vbaProject.bin')],
    ['the same in other letters, and with a backslash', office(types(MAIN.xlsx), 'xl\\VBAPROJECT.BIN')],
    ['a signature of macros', office(types(MAIN.xlsx), 'xl/vbaProjectSignature.bin')],
    ['a spreadsheet with Basic', open(ODS, 'Basic/Standard/Module1.xml')],
    ['a text with a script', open(ODT, 'Scripts/python/hello.py')],
  ])('refuses %s', (_, parts) => expect(detectOfficeType(parts)).toBe('macros'));

  it.each([
    ['a zip with anything else', { names: ['a.pdf', 'b.txt'], contentTypes: [], mimetypes: [] }],
    ['another Office file', office(types('application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'))],
    ['a template', office(types('application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml'))],
    ['two kinds in one', office(types(MAIN.xlsx, MAIN.docx))],
    ['the content types twice', office([types(MAIN.xlsx), types(MAIN.xlsx)])],
    ['both families in one', { ...office(types(MAIN.xlsx)), mimetypes: [ODS] }],
    ['content types with a DTD', office(`<!DOCTYPE Types [<!ENTITY x "y">]>${types(MAIN.xlsx)}`)],
    ['a content type that is written with references', office(types(MAIN.xlsx, 'application/vnd.ms-office.v&#98;aProject'))],
    ['another OpenDocument file', open('application/vnd.oasis.opendocument.presentation')],
    ['the mimetype twice', open([ODS, ODS])],
    ...['constructor', 'toString', '__proto__'].map((name): [string, OfficeParts] => [`a content type ${name}`, office(types(name))]),
    ['an e-book', { names: ['mimetype'], contentTypes: [], mimetypes: ['application/epub+zip'] }],
  ] satisfies [string, OfficeParts][])('does not know %s', (_, parts) => expect(detectOfficeType(parts)).toBeNull());

  it('a comment that names a kind is not a content type', () => {
    expect(detectOfficeType(office(`<Types><!-- <Override ContentType="${MAIN.xlsx}"/> --></Types>`))).toBeNull();
  });

  it('an empty folder for macros is none', () => {
    expect(detectOfficeType(open(ODS, 'Basic/', 'Configurations2/images/'))).toBe(ODS);
  });
});
