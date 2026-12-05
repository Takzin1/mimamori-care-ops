import { RegulatoryConflictError, RegulatoryValidationError, UnsafeDocumentError } from "../errors.ts";
import { readEntryText } from "../parsers/zip.ts";
import { CellWriteRefusedError, openWorkbook, patchWorkbook, rangeValues, splitSheetRef, type CellEdit, type CellScalar, type WorkbookModel } from "../parsers/xlsx.ts";
import type { FieldDefinition, FieldValue } from "../types.ts";
import { normalizeForCompare } from "../util/text.ts";

/**
 * Document format adapters (xlsx / JSON). Each reads and writes only the
 * declared fields and can prove that nothing else changed between two
 * versions — the core guarantee of the patch engine.
 */
export interface FieldEdit {
  field: FieldDefinition;
  value: FieldValue;
}

export interface FormatAdapter {
  readonly format: "xlsx" | "json";
  /** Parses and validates untrusted bytes (limits, macros, structure). */
  open(bytes: Uint8Array): OpenedDocument;
  /** Produces new bytes with only the edited fields changed (all-or-nothing). */
  write(bytes: Uint8Array, edits: readonly FieldEdit[]): Uint8Array;
  /** Every location that differs between two versions (used to verify a patch). */
  changedLocations(before: Uint8Array, after: Uint8Array): ChangedLocations;
}

export interface OpenedDocument {
  read(field: FieldDefinition): FieldValue;
  /** Reads a range of allowed values (enum source) from the document itself. */
  allowedValues(range: string): string[];
  /** True when `path` holds a formula (never writable). */
  isFormula(path: string): boolean;
  warnings: string[];
}

export interface ChangedLocations {
  /** `Sheet!A1` / JSON pointer of every changed value. */
  values: string[];
  /** Formula text changes (must always be empty after a patch). */
  formulas: string[];
  /** Cells whose style (書式) changed (must always be empty after a patch). */
  styles: string[];
  /** Package parts other than worksheets that changed (xlsx). */
  otherParts: string[];
}

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;

function scalarToField(value: CellScalar): FieldValue {
  if (value === null || value === "") return null;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return value;
}

// ── xlsx ──────────────────────────────────────────────────────────────

function cellsOf(field: FieldDefinition): string[] {
  if (!field.cells?.length) return [field.fieldPath];
  const sheet = splitSheetRef(field.fieldPath).sheet;
  return field.cells.map((ref) => (ref.includes("!") ? ref : `${sheet}!${ref}`));
}

function toCellEdits(edits: readonly FieldEdit[]): CellEdit[] {
  const out: CellEdit[] = [];
  for (const { field, value } of edits) {
    const cells = cellsOf(field);
    if (cells.length === 1) {
      out.push({ path: cells[0]!, value });
      continue;
    }
    const chars = value === null ? [] : [...String(value)];
    if (value !== null && chars.length !== cells.length) {
      throw new RegulatoryValidationError(`「${field.label}」は ${cells.length} 文字で入力してください。`);
    }
    cells.forEach((path, i) => out.push({ path, value: value === null ? null : chars[i]! }));
  }
  return out;
}

export const xlsxAdapter: FormatAdapter = {
  format: "xlsx",
  open(bytes) {
    if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new UnsafeDocumentError("document_too_large");
    const workbook: WorkbookModel = openWorkbook(bytes, { refuseMacros: true });
    return {
      warnings: workbook.warnings,
      read(field) {
        const values = cellsOf(field).map((path) => {
          const { sheet, ref } = splitSheetRef(path);
          return scalarToField(workbook.sheet(sheet).cells.get(ref)?.value ?? null);
        });
        if (values.length === 1) return values[0]!;
        return values.every((v) => v === null) ? null : values.map((v) => (v === null ? "" : String(v))).join("");
      },
      allowedValues(range) {
        return rangeValues(workbook, range.replace(/\$/g, "")).map((v) => String(v));
      },
      isFormula(path) {
        const { sheet, ref } = splitSheetRef(path);
        return Boolean(workbook.sheet(sheet).cells.get(ref)?.formula);
      },
    };
  },
  write(bytes, edits) {
    try {
      return patchWorkbook(bytes, toCellEdits(edits)).bytes;
    } catch (failure) {
      if (failure instanceof CellWriteRefusedError) {
        throw new RegulatoryConflictError(failure.reason === "formula_cell" ? "target_cell_has_formula" : "template_mismatch", `書き込みできないセルです（${failure.path}）。`);
      }
      throw failure;
    }
  },
  changedLocations(before, after) {
    const a = openWorkbook(before);
    const b = openWorkbook(after);
    const values: string[] = [];
    const formulas: string[] = [];
    const styles: string[] = [];
    const names = new Set([...a.sheets.map((s) => s.name), ...b.sheets.map((s) => s.name)]);
    for (const name of names) {
      if (!a.sheets.some((s) => s.name === name) || !b.sheets.some((s) => s.name === name)) {
        values.push(`${name}!*`);
        continue;
      }
      const x = a.sheet(name);
      const y = b.sheet(name);
      const refs = new Set([...x.cells.keys(), ...y.cells.keys()]);
      for (const ref of refs) {
        const p = x.cells.get(ref);
        const q = y.cells.get(ref);
        if ((p?.formula ?? null) !== (q?.formula ?? null)) formulas.push(`${name}!${ref}`);
        if (p && q && p.style !== q.style) styles.push(`${name}!${ref}`);
        // Cached results of formulas are recomputed by Excel on open; only inputs count.
        if (p?.formula || q?.formula) continue;
        if (scalarToField(p?.value ?? null) !== scalarToField(q?.value ?? null)) values.push(`${name}!${ref}`);
      }
    }
    // Parts other than worksheets and the calc flag in workbook.xml must be byte-identical.
    const otherParts: string[] = [];
    const sheetParts = new Set([...a.sheets.map((s) => s.path), ...b.sheets.map((s) => s.path)]);
    const partNames = new Set([...a.archive.byName.keys(), ...b.archive.byName.keys()]);
    for (const part of partNames) {
      if (sheetParts.has(part)) continue;
      if (part === "xl/workbook.xml") {
        // Only the recalculation request may differ.
        const strip = (xml: string | null) => (xml ?? "").replace(/ fullCalcOnLoad="1"/g, "");
        if (strip(readEntryText(a.archive, part)) !== strip(readEntryText(b.archive, part))) otherParts.push(part);
        continue;
      }
      const p = a.archive.byName.get(part);
      const q = b.archive.byName.get(part);
      if (!p || !q || p.crc32 !== q.crc32 || p.uncompressedSize !== q.uncompressedSize) otherParts.push(part);
    }
    return { values, formulas, styles, otherParts };
  },
};

// ── JSON ──────────────────────────────────────────────────────────────

const MAX_JSON_DEPTH = 64;

function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new RegulatoryValidationError("JSON Pointer must start with /");
  return pointer
    .slice(1)
    .split("/")
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function checkDepth(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) throw new UnsafeDocumentError("json_too_deep");
  if (value && typeof value === "object") for (const v of Object.values(value)) checkDepth(v, depth + 1);
}

function parseJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new UnsafeDocumentError("document_too_large");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new UnsafeDocumentError("json_invalid");
  }
  checkDepth(value);
  return value;
}

function getAt(root: unknown, pointer: string): unknown {
  let node: unknown = root;
  for (const token of parsePointer(pointer)) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, token)) return undefined;
    node = (node as Record<string, unknown>)[token];
  }
  return node;
}

function setAt(root: unknown, pointer: string, value: FieldValue) {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) throw new RegulatoryValidationError("cannot replace the document root");
  let node = root as Record<string, unknown>;
  for (const token of tokens.slice(0, -1)) {
    if (token === "__proto__" || token === "constructor" || token === "prototype") throw new RegulatoryValidationError("invalid pointer");
    const next = node[token];
    if (next === null || typeof next !== "object") throw new RegulatoryConflictError("template_mismatch", `JSON の対象位置がありません（${pointer}）。`);
    node = next as Record<string, unknown>;
  }
  const last = tokens.at(-1)!;
  if (last === "__proto__" || last === "constructor" || last === "prototype") throw new RegulatoryValidationError("invalid pointer");
  if (!Object.hasOwn(node, last)) throw new RegulatoryConflictError("template_mismatch", `JSON に項目がありません（${pointer}）。`);
  const current = node[last];
  if (current !== null && typeof current === "object") throw new RegulatoryConflictError("template_mismatch", `構造を持つ項目は上書きできません（${pointer}）。`);
  node[last] = value;
}

function detectIndent(text: string): number {
  const m = /\n( +)\S/.exec(text);
  return m ? m[1]!.length : 2;
}

function leafPaths(value: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      for (const [p, leaf] of leafPaths(v, `${prefix}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`)) out.set(p, leaf);
    }
    if (Object.keys(value).length === 0) out.set(prefix, Array.isArray(value) ? "[]" : "{}");
  } else {
    out.set(prefix, value);
  }
  return out;
}

export const jsonAdapter: FormatAdapter = {
  format: "json",
  open(bytes) {
    const root = parseJson(bytes);
    return {
      warnings: [],
      read(field) {
        const value = getAt(root, field.fieldPath);
        if (value === undefined || value === null) return null;
        if (typeof value === "string" || typeof value === "number") return value;
        if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
        throw new RegulatoryConflictError("template_mismatch", `値ではない項目です（${field.fieldPath}）。`);
      },
      allowedValues(range) {
        const list = getAt(root, range);
        return Array.isArray(list) ? list.map(String) : [];
      },
      isFormula() {
        return false;
      },
    };
  },
  write(bytes, edits) {
    const text = new TextDecoder().decode(bytes);
    const root = parseJson(bytes);
    for (const { field, value } of edits) setAt(root, field.fieldPath, value);
    return new TextEncoder().encode(`${JSON.stringify(root, null, detectIndent(text))}${text.endsWith("\n") ? "\n" : ""}`);
  },
  changedLocations(before, after) {
    const a = leafPaths(parseJson(before));
    const b = leafPaths(parseJson(after));
    const values = [...new Set([...a.keys(), ...b.keys()])].filter((k) => JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k)));
    return { values, formulas: [], styles: [], otherParts: [] };
  },
};

export function adapterFor(format: "xlsx" | "json"): FormatAdapter {
  return format === "xlsx" ? xlsxAdapter : jsonAdapter;
}

/** Locations a set of field edits is allowed to touch. */
export function editLocations(field: FieldDefinition): string[] {
  return cellsOf(field);
}

// ── Field value validation (deterministic, against the official template) ──

export function validateFieldValue(field: FieldDefinition, value: FieldValue, document: OpenedDocument | null): string[] {
  const problems: string[] = [];
  if (value === null) return problems;
  if (typeof value === "string" && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) problems.push("制御文字は入力できません。");
  if (field.valueType === "number") {
    const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
    if (!Number.isFinite(n)) problems.push("数値で入力してください。");
    else if (n < 0) problems.push("0 以上の数値で入力してください。");
    return problems;
  }
  const text = String(value);
  const c = field.constraint;
  if (c.exactLength !== undefined && [...text].length !== c.exactLength) problems.push(`${c.exactLength} 文字で入力してください（現在 ${[...text].length} 文字）。`);
  if (c.maxLength !== undefined && [...text].length > c.maxLength) problems.push(`${c.maxLength} 文字以内で入力してください。`);
  if (c.pattern !== undefined && !new RegExp(c.pattern, "u").test(text)) problems.push("入力形式が様式の規則と一致しません。");
  if (c.enumRange && document) {
    const allowed = document.allowedValues(c.enumRange);
    if (allowed.length && !allowed.some((v) => normalizeForCompare(v) === normalizeForCompare(text))) {
      problems.push("新しい様式の選択肢にない値です。様式の選択肢から選び直してください。");
    }
  }
  return problems;
}

export function normalizeFieldValue(field: FieldDefinition, value: FieldValue): FieldValue {
  if (value === null) return null;
  if (field.valueType === "number") {
    const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
    return Number.isFinite(n) ? n : value;
  }
  const text = String(value).trim();
  return text === "" ? null : text;
}
