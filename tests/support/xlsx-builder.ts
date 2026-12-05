import { escapeXmlAttr, escapeXmlText } from "../../src/regulatory/parsers/xml.ts";
import { parseCellRef } from "../../src/regulatory/parsers/xlsx.ts";
import { buildZip } from "../../src/regulatory/parsers/zip.ts";

/** Minimal, valid SpreadsheetML package for tests (shared strings, formulas, merges, validations). */
export type TestCell = string | number | { f: string; v?: number | string } | { s: string };

export interface TestSheet {
  name: string;
  state?: "visible" | "hidden";
  cells: Record<string, TestCell>;
  merges?: string[];
  validations?: Array<{ sqref: string; type: string; formula1?: string }>;
}

export function buildXlsx(sheets: readonly TestSheet[], extraParts: ReadonlyArray<[string, string]> = []): Uint8Array {
  const shared: string[] = [];
  const sharedIndex = (text: string) => {
    let i = shared.indexOf(text);
    if (i < 0) i = shared.push(text) - 1;
    return i;
  };
  const sheetXml = (sheet: TestSheet) => {
    const rows = new Map<number, string[]>();
    const refs = Object.keys(sheet.cells).sort((a, b) => {
      const x = parseCellRef(a);
      const y = parseCellRef(b);
      return x.row - y.row || x.col - y.col;
    });
    for (const ref of refs) {
      const cell = sheet.cells[ref]!;
      const { row } = parseCellRef(ref);
      let xml: string;
      if (typeof cell === "number") xml = `<c r="${ref}" s="1"><v>${cell}</v></c>`;
      else if (typeof cell === "string") xml = `<c r="${ref}" s="1" t="s"><v>${sharedIndex(cell)}</v></c>`;
      else if ("f" in cell) xml = `<c r="${ref}" s="2"${typeof cell.v === "string" ? ' t="str"' : ""}><f>${escapeXmlText(cell.f)}</f>${cell.v === undefined ? "" : `<v>${escapeXmlText(String(cell.v))}</v>`}</c>`;
      else xml = `<c r="${ref}" s="3"/>`; // styled empty input cell
      rows.set(row, [...(rows.get(row) ?? []), xml]);
    }
    const data = [...rows].map(([r, cells]) => `<row r="${r}">${cells.join("")}</row>`).join("");
    const merges = sheet.merges?.length ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "";
    const validations = sheet.validations?.length
      ? `<dataValidations count="${sheet.validations.length}">${sheet.validations.map((v) => `<dataValidation type="${v.type}" allowBlank="1" sqref="${v.sqref}">${v.formula1 ? `<formula1>${escapeXmlText(v.formula1)}</formula1>` : ""}</dataValidation>`).join("")}</dataValidations>`
      : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><dimension ref="A1"/><sheetData>${data}</sheetData>${merges}${validations}</worksheet>`;
  };
  const sheetParts = sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)] as [string, string]);
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${escapeXmlAttr(s.name)}" sheetId="${i + 1}"${s.state === "hidden" ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr calcId="191029"/></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf/><xf/><xf/><xf/></cellXfs></styleSheet>`;
  // Shared strings must be rendered after the sheets have registered their texts.
  const sst = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((t) => `<si><t xml:space="preserve">${escapeXmlText(t)}</t></si>`).join("")}</sst>`;
  return buildZip([
    ["[Content_Types].xml", contentTypes],
    ["_rels/.rels", rootRels],
    ["xl/workbook.xml", workbook],
    ["xl/_rels/workbook.xml.rels", workbookRels],
    ["xl/styles.xml", styles],
    ...sheetParts,
    ["xl/sharedStrings.xml", sst],
    ...extraParts,
  ]);
}
