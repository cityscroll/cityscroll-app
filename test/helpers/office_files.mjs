/** Build tiny ZIP, XLSX and DOCX files in memory for tests. */
import { crc32, deflateRawSync } from "node:zlib";

/**
 * ZIP of `{ name: text }`. `declaredSizes` overrides the unpacked size the
 * archive states for an entry, as a hostile file could.
 */
export function zipFiles(files, { declaredSizes = {} } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const body = Buffer.from(content);
    const packed = deflateRawSync(body);
    const sizes = Buffer.alloc(16);
    sizes.writeUInt32LE(crc32(body), 0);
    sizes.writeUInt32LE(packed.length, 4);
    sizes.writeUInt32LE(declaredSizes[name] ?? body.length, 8);
    sizes.writeUInt16LE(nameBytes.length, 12);
    const local = Buffer.alloc(14);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    const entry = Buffer.alloc(16);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    locals.push(local, sizes, nameBytes, packed);
    central.push(entry, sizes, tail, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** Workbook parts for `sheets: [{ name, state?, data }]`, where `data` is the sheetData XML. */
export function xlsxParts(sheets, { sharedStrings = [] } = {}) {
  const parts = {
    "xl/workbook.xml": `<workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}"><sheets>${sheets.map((sheet, index) => (
      `<sheet name="${sheet.name}" sheetId="${index + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${index + 1}"/>`
    )).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => (
      `<Relationship Id="rId${index + 1}" Type="worksheet" Target="worksheets/sheet${index + 1}.xml"/>`
    )).join("")}</Relationships>`,
    ...Object.fromEntries(sheets.map((sheet, index) => [
      `xl/worksheets/sheet${index + 1}.xml`,
      `<worksheet xmlns="${MAIN}"><sheetData>${sheet.data}</sheetData></worksheet>`,
    ])),
  };
  if (sharedStrings.length) {
    parts["xl/sharedStrings.xml"] = `<sst xmlns="${MAIN}">${sharedStrings.map((item) => `<si>${item}</si>`).join("")}</sst>`;
  }
  return parts;
}

/** One workbook whose sheets are grids of plain text: `{ name, state?, rows: [[text]] }`. */
export function textXlsx(sheets) {
  return zipFiles(xlsxParts(sheets.map(({ rows, ...sheet }) => ({
    ...sheet,
    data: rows.map((row) => `<row>${row.map((text) => `<c t="inlineStr"><is><t>${text}</t></is></c>`).join("")}</row>`).join(""),
  }))));
}

export function textDocx(paragraphs) {
  return zipFiles({
    "word/document.xml": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
      + `${paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`,
  });
}
