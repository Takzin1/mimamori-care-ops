import type { DiffKind, RegulatoryDiff, RegulatorySource, SourceReference, SourceRevision } from "../types.ts";
import { containsDate, maskDates, normalizeForCompare, stableId, textSimilarity } from "../util/text.ts";

/**
 * 介護保険サービスの名称（公式資料での表記）。長い名称を先に照合し、
 * 「地域密着型通所介護」を「通所介護」とも判定しないようにする。
 */
export const KAIGO_SERVICE_NAMES = [
  "定期巡回・随時対応型訪問介護看護",
  "夜間対応型訪問介護",
  "地域密着型通所介護",
  "認知症対応型通所介護",
  "小規模多機能型居宅介護",
  "看護小規模多機能型居宅介護",
  "認知症対応型共同生活介護",
  "地域密着型特定施設入居者生活介護",
  "地域密着型介護老人福祉施設入所者生活介護",
  "訪問入浴介護",
  "訪問看護",
  "訪問リハビリテーション",
  "居宅療養管理指導",
  "通所リハビリテーション",
  "短期入所生活介護",
  "短期入所療養介護",
  "特定施設入居者生活介護",
  "特定福祉用具販売",
  "福祉用具貸与",
  "居宅介護支援",
  "介護老人福祉施設",
  "介護老人保健施設",
  "介護医療院",
  "訪問介護",
  "通所介護",
].sort((a, b) => b.length - a.length);

/** Service names stated in the given headings/labels (deterministic substring match). */
export function servicesIn(texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of texts) {
    let text = raw.normalize("NFKC");
    for (const name of KAIGO_SERVICE_NAMES) {
      if (text.includes(name)) {
        found.add(name);
        text = text.split(name).join("\u0000");
      }
    }
  }
  return [...found].sort();
}

/** Leading enumerators: （３）, ３．, ③, (a), ア, 第三 … */
const NUMBERING = /^(?:[（(]\s*[0-9０-９一二三四五六七八九十a-zａ-ｚA-ZＡ-Ｚアイウエオカキクケコ]+\s*[)）]|[0-9０-９]+\s*[.．、]|[①-⑳]|第[一二三四五六七八九十百]+)\s*/;

export function stripNumbering(value: string): string {
  return normalizeForCompare(value.trim().replace(NUMBERING, ""));
}

export function onlyWhitespaceDiffers(a: string, b: string): boolean {
  return a.replace(/[\s　]+/g, "") === b.replace(/[\s　]+/g, "");
}

export type TextChange = { kind: Exclude<DiffKind, "ADD" | "MOVE" | "UNKNOWN"> | "NONE"; similarity: number };

/**
 * Classifies the change of one provision/cell whose identity is already
 * established (same key, or aligned by the engine). Order matters: the most
 * specific explanation wins, anything else is MODIFY.
 */
export function classifyTextChange(before: string, after: string): TextChange {
  if (before === after || onlyWhitespaceDiffers(before, after)) return { kind: "NONE", similarity: 1 };
  if (normalizeForCompare(before) === normalizeForCompare(after)) return { kind: "FORMAT_ONLY", similarity: 1 };
  const similarity = textSimilarity(before, after);
  if (normalizeForCompare(after) === "削除" || normalizeForCompare(after) === "(削除)") return { kind: "DELETE", similarity };
  if (containsDate(before) && containsDate(after) && maskDates(before) === maskDates(after)) return { kind: "EFFECTIVE_DATE_CHANGE", similarity };
  if (stripNumbering(before) === stripNumbering(after) && stripNumbering(before).length > 0) return { kind: "RENUMBER", similarity };
  return { kind: "MODIFY", similarity };
}

export interface DiffSide {
  source: RegulatorySource;
  revision: SourceRevision;
}

export function referenceFor(side: DiffSide, locator: string): SourceReference {
  return {
    sourceId: side.source.sourceId,
    revisionId: side.revision.revisionId,
    url: side.revision.retrievedFrom,
    contentHash: side.revision.contentHash,
    locator,
    legalForce: side.source.legalForce,
    title: side.source.documentTitle,
  };
}

const REVIEW_REASON: Record<DiffKind, string | null> = {
  ADD: "追加された規定・項目です。対象書類への影響を確認してください。",
  MODIFY: "文言が変更されています。意味の変化を確認してください。",
  DELETE: "削除された規定・項目です。対象書類からの削除要否を確認してください。",
  MOVE: null,
  RENUMBER: null,
  FORMAT_ONLY: null,
  EFFECTIVE_DATE_CHANGE: "日付・年度の表記が変わっています。施行日・期限への影響を確認してください。",
  UNKNOWN: "自動では変更の種類を断定できません。原文で確認してください。",
};

export interface DiffDraft {
  kind: DiffKind;
  before: { locator: string; text: string | null } | null;
  after: { locator: string; text: string | null } | null;
  label: string;
  serviceTypes: string[];
  count?: number;
  similarity?: number | null;
  reviewReason?: string | null;
  /** Force review even for MOVE / RENUMBER (e.g. 附則, input fields). */
  forceReview?: boolean;
}

export function buildDiff(from: DiffSide | null, to: DiffSide, draft: DiffDraft): RegulatoryDiff {
  const reason = draft.reviewReason ?? REVIEW_REASON[draft.kind];
  const requiresHumanReview = draft.kind !== "FORMAT_ONLY" && (draft.forceReview === true || reason !== null);
  const afterLocator = draft.after?.locator ?? `${draft.before?.locator ?? draft.label}（改定後になし）`;
  return {
    diffId: stableId("diff", from?.revision.revisionId ?? null, to.revision.revisionId, draft.kind, draft.before?.locator ?? null, draft.after?.locator ?? null),
    fromRevisionId: from?.revision.revisionId ?? null,
    toRevisionId: to.revision.revisionId,
    kind: draft.kind,
    location: { before: draft.before?.locator ?? null, after: draft.after?.locator ?? null, label: draft.label },
    beforeText: draft.before?.text ?? null,
    afterText: draft.after?.text ?? null,
    serviceTypes: draft.serviceTypes,
    effectiveAt: to.revision.effectiveAt,
    sourceReference: referenceFor(to, afterLocator),
    previousReference: from && draft.before ? referenceFor(from, draft.before.locator) : null,
    requiresHumanReview,
    reviewReason: requiresHumanReview ? (reason ?? "確認が必要です。") : null,
    count: draft.count ?? 1,
    similarity: draft.similarity ?? null,
  };
}

/** Longest common subsequence over keys (O(n·m); inputs are sibling lists). */
export function lcsPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** Diff kinds that change what a document must contain (vs. presentation). */
export function isSubstantive(kind: DiffKind): boolean {
  return kind !== "FORMAT_ONLY" && kind !== "MOVE" && kind !== "RENUMBER";
}
