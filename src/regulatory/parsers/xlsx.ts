import { UnsafeDocumentError } from "../errors.ts";
import { childElements, escapeXmlAttr, escapeXmlText, firstChild, hasInvalidXmlChars, localName, parseXml, textContent, type XmlElement } from "./xml.ts";
import { readEntryText, readZip, rewriteZip, type ZipArchive, type ZipLimits } from "./zip.ts";

/**
 * Read-mostly XLSX model plus a surgical cell writer.
 *
 * Patching never re-serializes a workbook: only the `<c>` element of each
 * target cell is replaced inside its sheet XML, every other zip entry keeps its
 * exact compressed bytes, and formula cells are refused as targets. Strings are
 * written as inline strings, which spreadsheet applications never evaluate as
 * formulas (formula injection is inert in the output file).
 */
export type CellScalar = string | number | boolean | null;

export interface CellModel {
  ref: string;
  row: number;
  col: number;
  /** OOXML cell type attribute (`s`, `str`, `inlineStr`, `b`, `e`, `n` or null). */
  type: string | null;
  style: string | null;
  /** Formula text, `<shared:si>` for a shared-formula follower, or null. */
  formula: string | null;
  value: CellScalar;
}

export interface MergedRange {
  ref: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface DataValidationModel {
  type: string | null;
  sqref: string;
  formula1: string | null;
  formula2: string | null;
}

export interface SheetModel {
  name: string;
  path: string;
  state: "visible" | "hidden" | "veryHidden";
  cells: Map<string, CellModel>;
  merged: MergedRange[];
  validations: DataValidationModel[];
}

export interface SheetInfo {
  name: string;
  path: string;
  state: "visible" | "hidden" | "veryHidden";
}

export interface WorkbookModel {
  archive: ZipArchive;
  sheets: SheetInfo[];
  sharedStrings: string[];
  warnings: string[];
  sheet(name: string): SheetModel;
}

// ── References ─────────────────────────────────────────────────────────

export function columnNumber(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function columnLetters(n: number): string {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function parseCellRef(ref: string): { row: number; col: number } {
  const m = /^\$?([A-Z]{1,3})\$?([1-9][0-9]{0,6})$/.exec(ref.toUpperCase());
  if (!m) throw new UnsafeDocumentError(`bad_cell_ref`);
  return { col: columnNumber(m[1]!), row: Number(m[2]) };
}

export function cellRef(row: number, col: number): string {
  return `${columnLetters(col)}${row}`;
}

/** `Sheet!A1` / `'Sheet name'!A1:B2` → parts. */
export function splitSheetRef(path: string): { sheet: string; ref: string } {
  const bang = path.lastIndexOf("!");
  if (bang <= 0) throw new UnsafeDocumentError("bad_sheet_ref");
  let sheet = path.slice(0, bang);
  if (sheet.startsWith("'") && sheet.endsWith("'")) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  return { sheet, ref: path.slice(bang + 1).replace(/\$/g, "") };
}

export function parseRange(ref: string): MergedRange {
  const [a, b] = ref.split(":");
  const s = parseCellRef(a!);
  const e = parseCellRef(b ?? a!);
  return { ref, top: Math.min(s.row, e.row), left: Math.min(s.col, e.col), bottom: Math.max(s.row, e.row), right: Math.max(s.col, e.col) };
}

// ── Reading ────────────────────────────────────────────────────────────

const XLSX_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const XLSM_MAIN = "application/vnd.ms-excel.sheet.macroEnabled.main+xml";

function resolvePartPath(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

function richText(si: XmlElement): string {
  // Phonetic runs (<rPh>) are furigana guides, not cell text.
  return textContent(si, new Set(["rPh", "phoneticPr"]));
}

export interface OpenWorkbookOptions {
  zipLimits?: ZipLimits;
  /** Refuse macro-enabled packages (default true). */
  refuseMacros?: boolean;
}

export function openWorkbook(bytes: Uint8Array, options: OpenWorkbookOptions = {}): WorkbookModel {
  const archive = readZip(bytes, options.zipLimits);
  const contentTypes = readEntryText(archive, "[Content_Types].xml");
  if (!contentTypes) throw new UnsafeDocumentError("not_ooxml");
  const types = parseXml(contentTypes);
  const overrides = childElements(types, "Override");
  const mainOverride = overrides.find((o) => o.attrs.ContentType === XLSX_MAIN || o.attrs.ContentType === XLSM_MAIN);
  if (!mainOverride) throw new UnsafeDocumentError("not_spreadsheet");
  const warnings: string[] = [];
  const hasMacros = mainOverride.attrs.ContentType === XLSM_MAIN || [...archive.byName.keys()].some((n) => /vbaProject\.bin$/i.test(n));
  if (hasMacros && options.refuseMacros !== false) throw new UnsafeDocumentError("macros_not_allowed");
  if ([...archive.byName.keys()].some((n) => n.startsWith("xl/externalLinks/"))) warnings.push("external_links_present");
  if ([...archive.byName.keys()].some((n) => /(activeX|embeddings)\//.test(n))) warnings.push("embedded_objects_present");

  const workbookPath = (mainOverride.attrs.PartName ?? "/xl/workbook.xml").replace(/^\//, "");
  const workbookXml = readEntryText(archive, workbookPath);
  if (!workbookXml) throw new UnsafeDocumentError("workbook_missing");
  const relsPath = workbookPath.replace(/([^/]+)$/, "_rels/$1.rels");
  const relsXml = readEntryText(archive, relsPath);
  if (!relsXml) throw new UnsafeDocumentError("workbook_rels_missing");
  const rels = new Map<string, { target: string; type: string; external: boolean }>();
  for (const rel of childElements(parseXml(relsXml), "Relationship")) {
    rels.set(rel.attrs.Id ?? "", { target: rel.attrs.Target ?? "", type: rel.attrs.Type ?? "", external: rel.attrs.TargetMode === "External" });
  }
  const workbook = parseXml(workbookXml);
  const sheetsEl = firstChild(workbook, "sheets");
  const sheets: SheetInfo[] = [];
  for (const s of sheetsEl ? childElements(sheetsEl, "sheet") : []) {
    const rid = Object.entries(s.attrs).find(([k]) => localName(k) === "id" && k !== "sheetId")?.[1] ?? "";
    const rel = rels.get(rid);
    if (!rel || rel.external || !/\/worksheet$/.test(rel.type)) continue;
    const state = s.attrs.state === "hidden" || s.attrs.state === "veryHidden" ? s.attrs.state : "visible";
    sheets.push({ name: s.attrs.name ?? "", path: resolvePartPath(workbookPath, rel.target), state });
  }
  const sharedRel = [...rels.values()].find((r) => /\/sharedStrings$/.test(r.type));
  const sharedStrings: string[] = [];
  if (sharedRel) {
    const sstXml = readEntryText(archive, resolvePartPath(workbookPath, sharedRel.target));
    if (sstXml) for (const si of childElements(parseXml(sstXml), "si")) sharedStrings.push(richText(si));
  }
  const cache = new Map<string, SheetModel>();
  return {
    archive,
    sheets,
    sharedStrings,
    warnings,
    sheet(name: string) {
      const hit = cache.get(name);
      if (hit) return hit;
      const info = sheets.find((s) => s.name === name);
      if (!info) throw new UnsafeDocumentError("sheet_not_found");
      const xml = readEntryText(archive, info.path);
      if (!xml) throw new UnsafeDocumentError("sheet_part_missing");
      const model = parseSheet(info, xml, sharedStrings);
      cache.set(name, model);
      return model;
    },
  };
}

export function parseSheet(info: SheetInfo, xml: string, sharedStrings: readonly string[]): SheetModel {
  const root = parseXml(xml);
  const cells = new Map<string, CellModel>();
  const sheetData = firstChild(root, "sheetData");
  for (const row of sheetData ? childElements(sheetData, "row") : []) {
    for (const c of childElements(row, "c")) {
      const ref = c.attrs.r;
      if (!ref) continue;
      const { row: r, col } = parseCellRef(ref);
      const type = c.attrs.t ?? null;
      const f = firstChild(c, "f");
      const v = firstChild(c, "v");
      const raw = v ? textContent(v) : null;
      let value: CellScalar = null;
      if (type === "s") value = raw !== null ? (sharedStrings[Number(raw)] ?? null) : null;
      else if (type === "inlineStr") {
        const is = firstChild(c, "is");
        value = is ? richText(is) : null;
      } else if (type === "str" || type === "e") value = raw;
      else if (type === "b") value = raw === "1";
      else if (raw !== null && raw !== "") value = Number(raw);
      const formula = f ? textContent(f) || (f.attrs.t === "shared" ? `<shared:${f.attrs.si ?? "?"}>` : `<${f.attrs.t ?? "formula"}>`) : null;
      cells.set(ref, { ref, row: r, col, type, style: c.attrs.s ?? null, formula, value });
    }
  }
  const merged: MergedRange[] = [];
  const mergeCells = firstChild(root, "mergeCells");
  for (const m of mergeCells ? childElements(mergeCells, "mergeCell") : []) {
    if (m.attrs.ref) merged.push(parseRange(m.attrs.ref));
  }
  const validations: DataValidationModel[] = [];
  const dvs = firstChild(root, "dataValidations");
  for (const dv of dvs ? childElements(dvs, "dataValidation") : []) {
    const f1 = firstChild(dv, "formula1");
    const f2 = firstChild(dv, "formula2");
    validations.push({ type: dv.attrs.type ?? null, sqref: dv.attrs.sqref ?? "", formula1: f1 ? textContent(f1) : null, formula2: f2 ? textContent(f2) : null });
  }
  // x14 data validations (extLst) are listed too: Excel stores list sources from other sheets there.
  for (const ext of childElements(firstChild(root, "extLst") ?? root, "ext")) {
    for (const holder of childElements(ext, "dataValidations")) {
      for (const dv of childElements(holder, "dataValidation")) {
        const f1 = firstChild(dv, "formula1");
        const sq = firstChild(dv, "sqref");
        validations.push({ type: dv.attrs.type ?? null, sqref: sq ? textContent(sq) : "", formula1: f1 ? textContent(f1).trim() : null, formula2: null });
      }
    }
  }
  return { name: info.name, path: info.path, state: info.state, cells, merged, validations };
}

export function cellValue(workbook: WorkbookModel, path: string): CellScalar {
  const { sheet, ref } = splitSheetRef(path);
  return workbook.sheet(sheet).cells.get(ref)?.value ?? null;
}

/** Values of a rectangular range in reading order (non-empty only). */
export function rangeValues(workbook: WorkbookModel, path: string): CellScalar[] {
  const { sheet, ref } = splitSheetRef(path);
  const range = parseRange(ref);
  const model = workbook.sheet(sheet);
  const out: CellScalar[] = [];
  for (let r = range.top; r <= range.bottom; r += 1) {
    for (let c = range.left; c <= range.right; c += 1) {
      const v = model.cells.get(cellRef(r, c))?.value;
      if (v !== null && v !== undefined && v !== "") out.push(v);
    }
  }
  return out;
}

export function mergedRangeAt(sheet: SheetModel, ref: string): MergedRange | null {
  const { row, col } = parseCellRef(ref);
  return sheet.merged.find((m) => row >= m.top && row <= m.bottom && col >= m.left && col <= m.right) ?? null;
}

// ── Writing ────────────────────────────────────────────────────────────

export interface CellEdit {
  /** `Sheet!A1` */
  path: string;
  value: string | number | null;
}

export class CellWriteRefusedError extends Error {
  readonly reason: "formula_cell" | "not_merge_anchor" | "invalid_characters" | "sheet_not_found";
  readonly path: string;
  constructor(reason: CellWriteRefusedError["reason"], path: string) {
    super(`Cell write refused (${reason}) at ${path}`);
    this.name = "CellWriteRefusedError";
    this.reason = reason;
    this.path = path;
  }
}

function newCellXml(ref: string, style: string | null, ph: string | null, value: string | number | null): string {
  const attrs = `r="${ref}"${style !== null ? ` s="${escapeXmlAttr(style)}"` : ""}${ph !== null ? ` ph="${escapeXmlAttr(ph)}"` : ""}`;
  if (value === null || value === "") return `<c ${attrs}/>`;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CellWriteRefusedError("invalid_characters", ref);
    return `<c ${attrs}><v>${String(value)}</v></c>`;
  }
  return `<c ${attrs} t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(value)}</t></is></c>`;
}

interface Splice {
  start: number;
  end: number;
  text: string;
}

function applySplices(xml: string, splices: Splice[]): string {
  const ordered = [...splices].sort((a, b) => b.start - a.start);
  let out = xml;
  for (const s of ordered) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}

/** Applies edits to one sheet's XML text, touching only the edited `<c>` elements. */
export function patchSheetXml(xml: string, sheetName: string, edits: ReadonlyArray<{ ref: string; value: string | number | null }>): string {
  const root = parseXml(xml);
  const sheetData = firstChild(root, "sheetData");
  if (!sheetData) throw new UnsafeDocumentError("sheet_data_missing");
  const rows = childElements(sheetData, "row");
  const splices: Splice[] = [];
  const pendingNewRows = new Map<number, Array<{ col: number; xml: string }>>();
  const merges = (firstChild(root, "mergeCells") ? childElements(firstChild(root, "mergeCells")!, "mergeCell") : [])
    .map((m) => parseRange(m.attrs.ref ?? "A1"));

  for (const edit of edits) {
    const { row, col } = parseCellRef(edit.ref);
    const path = `${sheetName}!${edit.ref}`;
    if (typeof edit.value === "string" && hasInvalidXmlChars(edit.value)) throw new CellWriteRefusedError("invalid_characters", path);
    const merge = merges.find((m) => row >= m.top && row <= m.bottom && col >= m.left && col <= m.right);
    if (merge && (merge.top !== row || merge.left !== col)) throw new CellWriteRefusedError("not_merge_anchor", path);
    const rowEl = rows.find((r) => Number(r.attrs.r) === row);
    if (!rowEl) {
      const list = pendingNewRows.get(row) ?? [];
      list.push({ col, xml: newCellXml(edit.ref, null, null, edit.value) });
      pendingNewRows.set(row, list);
      continue;
    }
    const cells = childElements(rowEl, "c");
    const existing = cells.find((c) => (c.attrs.r ?? "").toUpperCase() === edit.ref.toUpperCase());
    if (existing) {
      if (firstChild(existing, "f")) throw new CellWriteRefusedError("formula_cell", path);
      splices.push({ start: existing.start, end: existing.end, text: newCellXml(existing.attrs.r!, existing.attrs.s ?? null, existing.attrs.ph ?? null, edit.value) });
      continue;
    }
    // Insert in column order; inherit the row style when the row declares one.
    const style = rowEl.attrs.customFormat === "1" ? (rowEl.attrs.s ?? null) : null;
    const cellText = newCellXml(edit.ref, style, null, edit.value);
    const after = cells.find((c) => parseCellRef(c.attrs.r ?? "A1").col > col);
    if (after) splices.push({ start: after.start, end: after.start, text: cellText });
    else if (rowEl.selfClosing) {
      const open = xml.slice(rowEl.start, rowEl.end).replace(/\/>$/, ">");
      splices.push({ start: rowEl.start, end: rowEl.end, text: `${open}${cellText}</${rowEl.name}>` });
    } else splices.push({ start: rowEl.closeStart, end: rowEl.closeStart, text: cellText });
  }

  if (pendingNewRows.size > 0) {
    const rowName = rows[0]?.name ?? (sheetData.name.includes(":") ? `${sheetData.name.split(":")[0]}:row` : "row");
    for (const [rowNum, cells] of pendingNewRows) {
      const text = `<${rowName} r="${rowNum}">${cells.sort((a, b) => a.col - b.col).map((c) => c.xml).join("")}</${rowName}>`;
      const after = rows.find((r) => Number(r.attrs.r) > rowNum);
      const at = after ? after.start : sheetData.selfClosing ? -1 : sheetData.closeStart;
      if (at === -1) {
        splices.push({ start: sheetData.start, end: sheetData.end, text: `<${sheetData.name}>${text}</${sheetData.name}>` });
      } else splices.push({ start: at, end: at, text });
    }
  }

  // Keep <dimension> consistent if an edit falls outside it.
  const dimension = firstChild(root, "dimension");
  if (dimension?.attrs.ref) {
    const dim = parseRange(dimension.attrs.ref);
    let { top, left, bottom, right } = dim;
    for (const e of edits) {
      const { row, col } = parseCellRef(e.ref);
      top = Math.min(top, row);
      left = Math.min(left, col);
      bottom = Math.max(bottom, row);
      right = Math.max(right, col);
    }
    if (top !== dim.top || left !== dim.left || bottom !== dim.bottom || right !== dim.right) {
      splices.push({ start: dimension.start, end: dimension.end, text: `<${dimension.name} ref="${cellRef(top, left)}:${cellRef(bottom, right)}"/>` });
    }
  }
  return applySplices(xml, splices);
}

/** Ask spreadsheet applications to recalculate dependent formulas on open. */
export function requestFullCalcOnLoad(workbookXml: string): string {
  const root = parseXml(workbookXml);
  const calc = firstChild(root, "calcPr");
  if (calc) {
    if (calc.attrs.fullCalcOnLoad === "1") return workbookXml;
    const open = workbookXml.slice(calc.start, calc.openEnd);
    const patched = open.replace(/\s*\/?>$/, (end) => ` fullCalcOnLoad="1"${end.trim() === "/>" ? "/>" : ">"}`);
    return workbookXml.slice(0, calc.start) + patched + workbookXml.slice(calc.openEnd);
  }
  const prefix = root.name.includes(":") ? `${root.name.split(":")[0]}:` : "";
  return workbookXml.slice(0, root.closeStart) + `<${prefix}calcPr fullCalcOnLoad="1"/>` + workbookXml.slice(root.closeStart);
}

export interface WorkbookPatchResult {
  bytes: Uint8Array;
  changedParts: string[];
}

/**
 * Writes cell edits into a copy of the package. All edits are validated before
 * anything is produced (all-or-nothing).
 */
export function patchWorkbook(bytes: Uint8Array, edits: readonly CellEdit[], options: OpenWorkbookOptions = {}): WorkbookPatchResult {
  const workbook = openWorkbook(bytes, options);
  const bySheet = new Map<string, Array<{ ref: string; value: string | number | null }>>();
  for (const edit of edits) {
    const { sheet, ref } = splitSheetRef(edit.path);
    if (!workbook.sheets.some((s) => s.name === sheet)) throw new CellWriteRefusedError("sheet_not_found", edit.path);
    const list = bySheet.get(sheet) ?? [];
    list.push({ ref: ref.toUpperCase(), value: edit.value });
    bySheet.set(sheet, list);
  }
  const replacements = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  for (const [sheet, list] of bySheet) {
    const info = workbook.sheets.find((s) => s.name === sheet)!;
    const xml = readEntryText(workbook.archive, info.path)!;
    replacements.set(info.path, encoder.encode(patchSheetXml(xml, sheet, list)));
  }
  if (replacements.size > 0) {
    const workbookPath = [...workbook.archive.byName.keys()].find((n) => /^xl\/workbook\.xml$/.test(n)) ?? "xl/workbook.xml";
    const wbXml = readEntryText(workbook.archive, workbookPath);
    if (wbXml) {
      const next = requestFullCalcOnLoad(wbXml);
      if (next !== wbXml) replacements.set(workbookPath, encoder.encode(next));
    }
  }
  return { bytes: replacements.size ? rewriteZip(workbook.archive, replacements) : bytes, changedParts: [...replacements.keys()] };
}
