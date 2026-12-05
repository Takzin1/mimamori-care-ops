import { RegulatoryConflictError } from "../errors.ts";
import type { PatchOperation, PatchStatus } from "../types.ts";

/**
 * Human-in-the-loop state machine for one patch item.
 *
 *   DETECTED ──(mapping verified)──▶ PATCH_PROPOSED | REVIEW_REQUIRED
 *   MAPPED   ──(mapping verified)──▶ PATCH_PROPOSED | REVIEW_REQUIRED
 *   REVIEW_REQUIRED ──修正──▶ PATCH_PROPOSED
 *   PATCH_PROPOSED  ──承認──▶ APPROVED ──適用──▶ APPLIED ──取消──▶ ROLLED_BACK
 *   (any open state) ──却下──▶ REJECTED ──再検討──▶ REVIEW_REQUIRED
 *   APPROVED ──(document changed / mapping revoked)──▶ REVIEW_REQUIRED
 *
 * 承認 (approval) and 適用 (writing the document) are separate actions.
 * 保留 is a flag that blocks approval and application without losing state.
 */
export type ReviewAction = "propose" | "modify" | "approve" | "reject" | "reopen" | "apply" | "rollback" | "hold" | "release";

const ALLOWED: Record<ReviewAction, readonly PatchStatus[]> = {
  propose: ["DETECTED", "MAPPED"],
  modify: ["PATCH_PROPOSED", "REVIEW_REQUIRED"],
  approve: ["PATCH_PROPOSED"],
  reject: ["DETECTED", "MAPPED", "PATCH_PROPOSED", "REVIEW_REQUIRED", "APPROVED"],
  reopen: ["REJECTED", "APPROVED"],
  apply: ["APPROVED"],
  rollback: ["APPLIED"],
  hold: ["DETECTED", "MAPPED", "PATCH_PROPOSED", "REVIEW_REQUIRED", "APPROVED"],
  release: ["DETECTED", "MAPPED", "PATCH_PROPOSED", "REVIEW_REQUIRED", "APPROVED"],
};

const MESSAGES: Record<ReviewAction, string> = {
  propose: "この項目は再提案できる状態ではありません。",
  modify: "この項目は修正できる状態ではありません。",
  approve: "承認できるのは、値が提案済みの項目だけです。",
  reject: "この項目は却下できる状態ではありません。",
  reopen: "この項目は再検討に戻せる状態ではありません。",
  apply: "承認されていない項目は書類に反映できません。",
  rollback: "反映済みの項目だけ取り消せます。",
  hold: "この項目は保留にできる状態ではありません。",
  release: "この項目は保留を解除できる状態ではありません。",
};

export function assertTransition(patch: PatchOperation, action: ReviewAction): void {
  if (!ALLOWED[action].includes(patch.status)) {
    const reason = action === "apply" ? "patch_not_approved" : action === "rollback" || patch.status === "APPLIED" ? "patch_already_applied" : "patch_status_changed";
    throw new RegulatoryConflictError(reason, MESSAGES[action]);
  }
  if (patch.onHold && (action === "approve" || action === "apply" || action === "modify")) {
    throw new RegulatoryConflictError("patch_on_hold", "保留中の項目です。保留を解除してから操作してください。");
  }
  if (action === "hold" && patch.onHold) throw new RegulatoryConflictError("patch_status_changed", "すでに保留中です。");
  if (action === "release" && !patch.onHold) throw new RegulatoryConflictError("patch_status_changed", "保留中ではありません。");
}

export const STATUS_LABEL: Record<PatchStatus, string> = {
  DETECTED: "対応関係なし",
  MAPPED: "対応関係が未確認",
  PATCH_PROPOSED: "変更案あり（承認待ち）",
  REVIEW_REQUIRED: "入力・確認が必要",
  APPROVED: "承認済み（未反映）",
  APPLIED: "書類に反映済み",
  REJECTED: "却下",
  ROLLED_BACK: "取り消し済み",
};
