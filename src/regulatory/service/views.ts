import type {
  CarryPolicy,
  DiffKind,
  FieldValue,
  Jurisdiction,
  LegalForce,
  MappingReviewStatus,
  PatchOperation,
  PatchStatus,
  DocumentVersionReason,
} from "../types.ts";

/**
 * View models shared by the HTTP API and the browser UI. Runtime-neutral:
 * no Node built-ins, so the UI bundle can import them.
 */

export const DIFF_KIND_LABEL: Record<DiffKind, string> = {
  ADD: "追加",
  MODIFY: "変更",
  DELETE: "削除",
  MOVE: "位置の移動",
  RENUMBER: "番号の変更",
  FORMAT_ONLY: "表記だけの変更",
  EFFECTIVE_DATE_CHANGE: "日付の変更",
  UNKNOWN: "判定できない変更（人が確認）",
};

export const CARRY_POLICY_LABEL: Record<CarryPolicy, string> = {
  carry: "旧様式の記入内容を転記",
  review: "旧様式の値を参考に確認",
  manual_entry: "新しく入力が必要",
};

export const LEGAL_FORCE_TEXT: Record<LegalForce, string> = {
  law: "法令（法律・政令・省令）",
  public_notice: "告示",
  administrative_guidance: "通知・事務連絡",
  interpretive_qa: "Q&A",
  procedural_form: "様式",
  reference: "参考資料",
};

export const VERSION_REASON_LABEL: Record<DocumentVersionReason, string> = {
  uploaded: "アップロード",
  official_template: "公式様式（未記入）",
  patch_applied: "承認した変更を反映",
  rollback: "変更の取り消し",
};

export const PATCH_ACTIONS = ["approve", "reject", "hold", "release", "modify", "reopen", "rollback"] as const;
export type PatchActionName = (typeof PATCH_ACTIONS)[number];

export const PATCH_ACTION_LABEL: Record<PatchActionName, string> = {
  approve: "承認",
  reject: "却下",
  hold: "保留",
  release: "保留を解除",
  modify: "修正",
  reopen: "再検討に戻す",
  rollback: "取り消す",
};

export interface MeView {
  tenantId: string;
  /** `platform`: a member of the platform tenant, who reviews national mappings (no office documents). */
  scope: "tenant" | "platform";
  actorId: string;
  roles: string[];
  can: { prepare: boolean; decide: boolean; measure: boolean; reviewMappings: boolean };
}

export const MAPPING_ACTIONS = ["verify", "reject", "revoke"] as const;
export type MappingActionName = (typeof MAPPING_ACTIONS)[number];

export const MAPPING_ACTION_LABEL: Record<MappingActionName, string> = {
  verify: "確認済みにする",
  reject: "却下",
  revoke: "確認を取り消す",
};

export const MAPPING_STATUS_LABEL: Record<MappingReviewStatus, string> = {
  candidate: "確認待ち",
  verified: "確認済み",
  rejected: "却下",
};

/** One field of an official form, with the label text pinned in the official file. */
export interface MappingFieldView {
  templateId: string;
  templateTitle: string;
  fieldId: string;
  label: string;
  fieldPath: string;
  /** Label cells of the official form (cell and the text it must contain). */
  officialLabels: Array<{ ref: string; text: string }>;
  note: string | null;
}

/** A national field mapping as the platform reviewer (監修者) sees it. */
export interface MappingReviewView {
  mappingId: string;
  mappingVersion: number;
  reviewStatus: MappingReviewStatus;
  statusLabel: string;
  carryPolicy: CarryPolicy;
  policyLabel: string;
  rationale: string;
  target: MappingFieldView;
  from: MappingFieldView | null;
  requirement: { requirementId: string; summary: string; locator: string } | null;
  source: SourceLinkView | null;
  /** The official form change at the target field, when the diff found one. */
  diff: DiffView | null;
  jurisdiction: Jurisdiction;
  serviceType: string | null;
  validFrom: string | null;
  validTo: string | null;
  proposedBy: string;
  verifiedBy: string | null;
  verifiedAt: string | null;
  reviewNote: string | null;
  allowedActions: MappingActionName[];
  /** Why this reviewer cannot verify it (shown instead of the button). */
  blockedReason: string | null;
}

export interface MappingReviewListView {
  mappings: MappingReviewView[];
  counts: Record<MappingReviewStatus, number>;
}

export interface SourceLinkView {
  title: string;
  /** Official URL of the retrieved file or page. */
  url: string;
  /** URL with a page fragment when the locator names a PDF page. */
  href: string;
  locator: string | null;
  legalForce: LegalForce;
  legalForceLabel: string;
  revisionId: string;
  contentHash: string;
  retrievedAt: string | null;
}

export interface DiffView {
  diffId: string;
  kind: DiffKind;
  kindLabel: string;
  label: string;
  before: string | null;
  after: string | null;
  beforeText: string | null;
  afterText: string | null;
  serviceTypes: string[];
  requiresHumanReview: boolean;
  reviewReason: string | null;
  count: number;
  source: SourceLinkView;
  previous: SourceLinkView | null;
}

export interface FormChangesView {
  /** Changes on the sheets this document's fields use, and changes tagged with the selected service. */
  related: DiffView[];
  /** Everything else of the same revision pair, as counts only (expandable). */
  others: Array<{ group: string; count: number }>;
  otherCount: number;
  /** Changes tagged only with other services (not shown). */
  otherServiceCount: number;
}

export interface UpdateDocumentView {
  documentId: string;
  title: string;
  synthetic: boolean;
  jurisdiction: Jurisdiction | null;
  patchSetId: string | null;
  state: "not_started" | "in_review" | "ready_to_apply" | "done";
  openItems: number;
  approvedNotApplied: number;
  appliedItems: number;
}

export interface UpdateSummaryView {
  updateId: string;
  title: string;
  summary: string;
  publishedAt: string | null;
  publishedAtBasis: string | null;
  effectiveAt: string | null;
  effectiveAtBasis: string | null;
  serviceTypes: string[];
  sources: Array<SourceLinkView & { role: "new_form" | "old_form" | "related" }>;
  documents: UpdateDocumentView[];
  /** Items waiting for a person (no decision yet), across this tenant's documents. */
  unreviewedCount: number;
  documentsNotStarted: number;
  diffCount: number;
  diffsRequiringReview: number;
  /** Templates whose documents this update affects (for the upload form). */
  affectedTemplates: Array<{ templateId: string; title: string }>;
}

export interface UpdateDetailView extends UpdateSummaryView {
  serviceType: string;
  formChanges: FormChangesView;
}

export interface DocumentVersionView {
  version: number;
  reason: DocumentVersionReason;
  reasonLabel: string;
  contentHash: string;
  byteLength: number;
  createdBy: string;
  createdAt: string;
  patchIds: string[];
  derivedFromRevisionId: string | null;
}

export interface DocumentView {
  documentId: string;
  templateId: string;
  templateTitle: string;
  title: string;
  format: "xlsx" | "json";
  synthetic: boolean;
  jurisdiction: Jurisdiction | null;
  currentVersion: number;
  createdBy: string;
  createdAt: string;
  versions: DocumentVersionView[];
}

export interface PatchItemView {
  patch: PatchOperation;
  statusLabel: string;
  policyLabel: string | null;
  /** The value shown as "after" (approved/proposed value, else the suggestion). */
  displayAfter: FieldValue;
  source: SourceLinkView | null;
  diff: DiffView | null;
  mapping: { mappingId: string; reviewStatus: string; verifiedBy: string | null; verifiedAt: string | null; rationale: string } | null;
  allowedActions: PatchActionName[];
  /** Allowed values read from the official form (for 修正). */
  choices: string[];
}

export interface PatchSetView {
  patchSetId: string;
  updateId: string;
  updateTitle: string;
  effectiveAt: string | null;
  serviceType: string;
  createdBy: string;
  createdAt: string;
  sourceDocument: DocumentView | null;
  targetDocument: DocumentView;
  items: PatchItemView[];
  counts: Record<PatchStatus, number>;
  heldCount: number;
  readyToApply: number;
  formChanges: FormChangesView;
}

export interface MeasurementKpiView {
  report: unknown;
  recallBasis: string;
  expectedChanges: Array<{ id: string; description: string; detected: boolean }>;
}
