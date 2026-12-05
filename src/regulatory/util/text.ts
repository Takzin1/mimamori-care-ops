import { createHash } from "node:crypto";

/** SHA-256 hex digest of raw bytes (the registry's content identity). */
export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Short deterministic identifier derived from parts (stable across runs). */
export function stableId(prefix: string, ...parts: Array<string | number | null | undefined>): string {
  const digest = createHash("sha256")
    .update(parts.map((p) => (p === null || p === undefined ? "\u0000" : String(p))).join("\u001f"))
    .digest("hex");
  return `${prefix}-${digest.slice(0, 20)}`;
}

const DASHES = /[‐-―−ー－﹣﹘]/g;

/**
 * Comparison form of regulatory text. Differences that disappear here are
 * FORMAT_ONLY (width, line breaks, spacing, dash variants), never content.
 * Long vowel "ー" is folded with dashes only for comparison of layout labels,
 * where MHLW forms mix "－" / "ー" / "-" in identical labels.
 */
export function normalizeForCompare(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(DASHES, "-")
    .replace(/[\s　]+/g, "")
    .trim();
}

/** Display form: NFKC-free (keeps the official characters), collapses whitespace runs only. */
export function compactWhitespace(value: string): string {
  return value.replace(/[ \t　]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

/** Dice coefficient over character bigrams of normalized text (0..1). */
export function textSimilarity(a: string, b: string): number {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return x === y ? 1 : 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i += 1) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < y.length - 1; i += 1) {
    const g = y.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      overlap += 1;
      grams.set(g, n - 1);
    }
  }
  return (2 * overlap) / (x.length - 1 + (y.length - 1));
}

const ERA_DATE = /(?:令和|平成|昭和)(?:元|[0-9０-９一二三四五六七八九十]+)年(?:度)?(?:(?:[0-9０-９一二三四五六七八九十]+)月(?:(?:[0-9０-９一二三四五六七八九十]+)日)?)?/g;
const ISO_DATE = /\b\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b/g;

/** Text with era / ISO dates and fiscal-year expressions masked (for EFFECTIVE_DATE_CHANGE). */
export function maskDates(value: string): string {
  return normalizeForCompare(value).replace(ERA_DATE, "<date>").replace(ISO_DATE, "<date>");
}

export function containsDate(value: string): boolean {
  ERA_DATE.lastIndex = 0;
  ISO_DATE.lastIndex = 0;
  const v = value.normalize("NFKC");
  return ERA_DATE.test(v) || ISO_DATE.test(v);
}

/**
 * Spreadsheet/CSV formula-injection guard (OWASP): values that a spreadsheet
 * would evaluate are prefixed with an apostrophe in text exports.
 */
export function neutralizeSpreadsheetText(value: string): string {
  return /^[=+\-@\t\r＝＋－＠]/.test(value) ? `'${value}` : value;
}

export function looksLikeFormula(value: string): boolean {
  return /^[=+\-@＝＋－＠]/.test(value.trimStart()) && !/^-?\d+(\.\d+)?$/.test(value.trim());
}

/** CSV cell (RFC 4180 quoting + formula neutralization). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = neutralizeSpreadsheetText(typeof value === "string" ? value : JSON.stringify(value));
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
