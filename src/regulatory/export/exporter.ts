import type { EvidenceEvent, FieldValue } from "../types.ts";
import type { PatchSetView } from "../service/views.ts";
import { csvCell } from "../util/text.ts";

/**
 * Exports of a patch set: change history (CSV for Excel, JSON for systems)
 * and an evidence bundle for audits. CSV cells are neutralized against
 * formula injection; text from documents is never evaluated.
 *
 * The evidence bundle supports explaining what changed, why, on which
 * official basis and who approved it. It does not certify compliance.
 */

export const EVIDENCE_DISCLAIMER =
  "この記録は、書類の変更内容・理由・根拠資料・承認者を説明するためのものです。法令や通知への適合を保証するものではありません。最終的な判断は事業者と指定権者の確認によります。";

const value = (v: FieldValue) => (v === null ? "" : String(v));

const HEADER = [
  "番号",
  "項目",
  "セル・位置",
  "状態",
  "変更前の値",
  "変更後の値",
  "旧様式の値（参考）",
  "反映方法",
  "修正理由",
  "確認が必要な理由",
  "根拠資料",
  "根拠箇所",
  "資料の位置づけ",
  "根拠資料URL",
  "根拠資料SHA-256",
  "様式の変更",
  "対応関係の確認者",
  "承認者",
  "承認日時",
  "反映した版",
  "反映日時",
  "判断メモ",
];

export function patchHistoryCsv(view: PatchSetView): string {
  const rows = view.items.map((item, index) => {
    const p = item.patch;
    return [
      index + 1,
      p.targetField.label,
      p.targetField.fieldPath,
      item.statusLabel,
      value(p.beforeValue),
      value(p.afterValue),
      value(p.suggestedValue),
      item.policyLabel ?? "対応関係が未確認",
      p.rationale,
      p.reviewReasons.join(" / "),
      item.source?.title ?? "",
      item.source?.locator ?? "",
      item.source?.legalForceLabel ?? "",
      item.source?.url ?? "",
      item.source?.contentHash ?? "",
      item.diff ? `${item.diff.kindLabel}：${item.diff.label}` : "",
      item.mapping?.verifiedBy ?? "",
      p.approvedBy ?? "",
      p.approvedAt ?? "",
      p.appliedVersion ?? "",
      p.appliedAt ?? "",
      p.decisionNote ?? "",
    ];
  });
  // BOM so Excel opens UTF-8 Japanese text correctly.
  return `\uFEFF${[HEADER, ...rows].map((row) => row.map((cell) => csvCell(typeof cell === "number" ? String(cell) : cell)).join(",")).join("\r\n")}\r\n`;
}

export function patchHistoryJson(view: PatchSetView, now: Date): string {
  return `${JSON.stringify(
    {
      format: "mimamori-regulatory-patch-history/1",
      generatedAt: now.toISOString(),
      disclaimer: EVIDENCE_DISCLAIMER,
      patchSet: {
        patchSetId: view.patchSetId,
        updateId: view.updateId,
        updateTitle: view.updateTitle,
        effectiveAt: view.effectiveAt,
        serviceType: view.serviceType,
        createdBy: view.createdBy,
        createdAt: view.createdAt,
      },
      sourceDocument: view.sourceDocument,
      targetDocument: view.targetDocument,
      items: view.items.map((i) => ({ ...i.patch, statusLabel: i.statusLabel, source: i.source, diff: i.diff, mapping: i.mapping })),
    },
    null,
    2,
  )}\n`;
}

export function evidenceBundleJson(input: {
  generatedAt: string;
  generatedBy: string;
  view: PatchSetView;
  revisions: unknown[];
  tenantEvents: EvidenceEvent[];
  platformEvents: EvidenceEvent[];
  tenantChain: { ok: boolean; count: number; brokenAtSeq: number | null };
  platformChain: { ok: boolean; count: number; brokenAtSeq: number | null };
}): string {
  return `${JSON.stringify(
    {
      format: "mimamori-regulatory-evidence/1",
      generatedAt: input.generatedAt,
      generatedBy: input.generatedBy,
      disclaimer: EVIDENCE_DISCLAIMER,
      howToVerify:
        "各イベントの hash は、hash を除いたイベントをキー順に並べた JSON の SHA-256 です。prevHash は同じテナントの直前のイベントの hash です。chainVerification は出力時点で全イベントを検証した結果です。",
      chainVerification: { tenant: input.tenantChain, platform: input.platformChain },
      patchSet: {
        patchSetId: input.view.patchSetId,
        updateId: input.view.updateId,
        updateTitle: input.view.updateTitle,
        serviceType: input.view.serviceType,
      },
      officialSources: input.revisions,
      documents: { source: input.view.sourceDocument, target: input.view.targetDocument },
      changes: input.view.items.map((i) => ({
        patchId: i.patch.patchId,
        field: i.patch.targetField,
        status: i.patch.status,
        beforeValue: i.patch.beforeValue,
        afterValue: i.patch.afterValue,
        rationale: i.patch.rationale,
        reviewReasons: i.patch.reviewReasons,
        sourceReference: i.patch.sourceReference,
        regulatoryDiff: i.diff,
        mapping: i.mapping,
        approvedBy: i.patch.approvedBy,
        approvedAt: i.patch.approvedAt,
        appliedVersion: i.patch.appliedVersion,
        decisionNote: i.patch.decisionNote,
      })),
      events: { tenant: input.tenantEvents, platform: input.platformEvents },
    },
    null,
    2,
  )}\n`;
}
