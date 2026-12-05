import { mergedRangeAt, splitSheetRef, type WorkbookModel } from "../parsers/xlsx.ts";
import type { DocumentTemplate } from "../types.ts";
import { normalizeForCompare } from "../util/text.ts";

export interface TemplateIssue {
  fieldId: string;
  path: string;
  problem: "sheet_missing" | "anchor_mismatch" | "target_is_formula" | "target_not_merge_anchor";
  expected?: string;
  actual?: string;
}

/**
 * Checks a template profile against an actual workbook: every anchor label
 * must read as expected, every input cell must be writable (no formula, a
 * merge anchor). A profile that does not match is never used to write.
 */
export function verifyTemplate(template: DocumentTemplate, workbook: WorkbookModel): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  const sheetNames = new Set(workbook.sheets.map((s) => s.name));
  for (const field of template.fields) {
    for (const anchor of field.anchors) {
      const { sheet, ref } = splitSheetRef(anchor.ref);
      if (!sheetNames.has(sheet)) {
        issues.push({ fieldId: field.fieldId, path: anchor.ref, problem: "sheet_missing" });
        continue;
      }
      const actual = workbook.sheet(sheet).cells.get(ref)?.value;
      if (normalizeForCompare(String(actual ?? "")) !== normalizeForCompare(anchor.text)) {
        issues.push({ fieldId: field.fieldId, path: anchor.ref, problem: "anchor_mismatch", expected: anchor.text, actual: String(actual ?? "") });
      }
    }
    const targets = field.cells?.length ? field.cells.map((c) => (c.includes("!") ? c : `${splitSheetRef(field.fieldPath).sheet}!${c}`)) : [field.fieldPath];
    for (const target of targets) {
      const { sheet, ref } = splitSheetRef(target);
      if (!sheetNames.has(sheet)) {
        issues.push({ fieldId: field.fieldId, path: target, problem: "sheet_missing" });
        continue;
      }
      const model = workbook.sheet(sheet);
      if (model.cells.get(ref)?.formula) issues.push({ fieldId: field.fieldId, path: target, problem: "target_is_formula" });
      const merge = mergedRangeAt(model, ref);
      if (merge && merge.ref.split(":")[0] !== ref) issues.push({ fieldId: field.fieldId, path: target, problem: "target_not_merge_anchor" });
    }
  }
  return issues;
}
