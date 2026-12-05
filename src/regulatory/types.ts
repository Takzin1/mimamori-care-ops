/**
 * REGULATORY PATCH domain model.
 *
 *   Regulatory Source → Revision → Provision → Regulatory Diff
 *     → Requirement → Document Template → Document Field → Patch Operation
 *
 * Kept free of I/O so the browser UI, the HTTP boundary and the CLI share it.
 */

// ── Sources ───────────────────────────────────────────────────────────

export const SOURCE_TYPES = [
  "statute", // 法律
  "cabinet_order", // 政令
  "ministerial_ordinance", // 省令
  "public_notice", // 告示
  "notice", // 通知
  "office_memo", // 事務連絡
  "qa", // Q&A
  "comparison_table", // 新旧対照表
  "consolidated_text", // 改正後全文
  "official_form", // 様式（Excel 様式・標準様式）
  "form_example", // 記入例
  "checklist", // チェックリスト
  "reference", // 参考資料・概要
  "index_page", // 公式ページ（資料一覧）
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/**
 * Legal force is NOT interchangeable. A Q&A never outranks the ordinance it
 * interprets; a form is procedural. The UI shows this tier next to every link.
 */
export type LegalForce =
  | "law" // 法律・政令・省令（法規範）
  | "public_notice" // 告示（委任に基づく基準）
  | "administrative_guidance" // 通知・事務連絡（行政解釈）
  | "interpretive_qa" // Q&A（解釈の補足）
  | "procedural_form" // 様式・記入例・チェックリスト
  | "reference"; // 参考資料

export const LEGAL_FORCE_BY_SOURCE_TYPE: Record<SourceType, LegalForce> = {
  statute: "law",
  cabinet_order: "law",
  ministerial_ordinance: "law",
  public_notice: "public_notice",
  notice: "administrative_guidance",
  office_memo: "administrative_guidance",
  qa: "interpretive_qa",
  comparison_table: "reference",
  consolidated_text: "reference",
  official_form: "procedural_form",
  form_example: "procedural_form",
  checklist: "procedural_form",
  reference: "reference",
  index_page: "reference",
};

export const LEGAL_FORCE_LABEL: Record<LegalForce, string> = {
  law: "法令（法律・政令・省令）",
  public_notice: "告示",
  administrative_guidance: "通知・事務連絡",
  interpretive_qa: "Q&A",
  procedural_form: "様式",
  reference: "参考資料",
};

/** `national` or `local:<地方公共団体コード>`; unknown jurisdiction blocks patching. */
export type Jurisdiction = "national" | `local:${string}`;

export interface RegulatorySource {
  sourceId: string;
  sourceType: SourceType;
  legalForce: LegalForce;
  /** Canonical official URL of the logical document (page or file). */
  sourceUrl: string;
  documentTitle: string;
  issuingAuthority: string;
  documentNumber: string | null;
  jurisdiction: Jurisdiction;
  serviceTypes: string[];
  createdAt: string;
}

export type ExtractionStatus = "pending" | "extracted" | "unsupported_format" | "failed";
export type SourceVerificationStatus = "official_host_verified" | "hash_verified" | "unverified" | "hash_mismatch";

/** One immutable retrieved original. Same sourceId + new content hash ⇒ new revision. */
export interface SourceRevision {
  revisionId: string;
  sourceId: string;
  supersedesRevisionId: string | null;
  /** URL the bytes were actually retrieved from (after allowed redirects). */
  retrievedFrom: string;
  /** 公開日（Web 掲載日。HTTP Last-Modified 等。公布日・施行日とは別） */
  publishedAt: string | null;
  /** 公布日（法令・告示）。 */
  promulgatedAt: string | null;
  /** 施行日・適用開始日。 */
  effectiveAt: string | null;
  /** 取得日時。 */
  retrievedAt: string;
  contentHash: string;
  byteLength: number;
  mediaType: string;
  /** Content-addressed blob path of the immutable original. */
  originalFilePath: string;
  httpEtag: string | null;
  httpLastModified: string | null;
  /** Upstream revision identity, e.g. e-Gov `law_revision_id`. */
  upstreamRevisionId: string | null;
  extractionStatus: ExtractionStatus;
  extractionNote: string | null;
  sourceVerificationStatus: SourceVerificationStatus;
}

// ── Structured provisions ─────────────────────────────────────────────

export type ProvisionKind =
  | "law_title"
  | "part" // 編
  | "chapter" // 章
  | "section" // 節
  | "subsection" // 款
  | "division" // 目
  | "article" // 条
  | "paragraph" // 項
  | "item" // 号
  | "subitem" // イロハ 等
  | "suppl_provision" // 附則
  | "appdx_table" // 別表
  | "table_row"
  | "sheet" // Excel シート
  | "cell" // Excel セル（ラベル・注記）
  | "input_field" // 入力欄
  | "validation" // 入力規則
  | "formula_group"; // 数式（集約）

export interface ProvisionNode {
  /** Stable structural key, e.g. `main/ch:3/art:5/para:2/item:1` or `sheet:基本情報入力シート!L15`. */
  key: string;
  kind: ProvisionKind;
  /** Human label: 第五条第二項第一号 / 基本情報入力シート!L15 */
  label: string;
  num: string | null;
  caption: string | null;
  /** Own text (children excluded). */
  text: string;
  order: number;
  parentKey: string | null;
  /** Chapter/section heading path used for service tagging and display. */
  headingPath: string[];
}

// ── Diffs ─────────────────────────────────────────────────────────────

export const DIFF_KINDS = [
  "ADD",
  "MODIFY",
  "DELETE",
  "MOVE",
  "RENUMBER",
  "FORMAT_ONLY",
  "EFFECTIVE_DATE_CHANGE",
  "UNKNOWN",
] as const;
export type DiffKind = (typeof DIFF_KINDS)[number];

export interface SourceReference {
  sourceId: string;
  revisionId: string;
  url: string;
  contentHash: string;
  /** 条項番号・シート!セル・ページ等。 */
  locator: string;
  legalForce: LegalForce;
  title: string;
}

export interface RegulatoryDiff {
  diffId: string;
  fromRevisionId: string | null;
  toRevisionId: string;
  kind: DiffKind;
  /** 変更箇所 */
  location: { before: string | null; after: string | null; label: string };
  beforeText: string | null;
  afterText: string | null;
  serviceTypes: string[];
  effectiveAt: string | null;
  /** 根拠資料・根拠箇所（改定後。削除は改定前）。 */
  sourceReference: SourceReference;
  previousReference: SourceReference | null;
  requiresHumanReview: boolean;
  reviewReason: string | null;
  /** Number of underlying nodes aggregated into this entry (e.g. a block MOVE). */
  count: number;
  similarity: number | null;
}

// ── Requirements, templates, mappings ─────────────────────────────────

export interface RegulatoryRequirement {
  requirementId: string;
  sourceId: string;
  locator: string;
  summary: string;
  serviceTypes: string[];
  jurisdiction: Jurisdiction;
  validFrom: string | null;
  validTo: string | null;
}

export type FieldValueType = "text" | "number" | "enum" | "date";
export type FieldValue = string | number | null;

export interface FieldLabelAnchor {
  /** `Sheet!A1` (xlsx) — cell that must contain `text` (normalized) in the official template. */
  ref: string;
  text: string;
}

export interface FieldConstraint {
  maxLength?: number;
  exactLength?: number;
  pattern?: string;
  /** Allowed values read from the official template itself (`Sheet!A4:A57`). */
  enumRange?: string;
}

export interface FieldDefinition {
  fieldId: string;
  label: string;
  /** xlsx: `Sheet!L15`; json: JSON Pointer. */
  fieldPath: string;
  valueType: FieldValueType;
  anchors: FieldLabelAnchor[];
  constraint: FieldConstraint;
  serviceTypes: string[];
  /** Note shown to reviewers (plain Japanese). */
  note: string | null;
  /**
   * Digit-per-cell input boxes (e.g. 郵便番号 written one digit per cell):
   * the value is the concatenation of these cells, one character each.
   * When set, `fieldPath` is the first of them.
   */
  cells?: string[];
}

export interface DocumentTemplate {
  templateId: string;
  title: string;
  format: "xlsx" | "json";
  /** Official form this template profile describes, pinned by hash. */
  sourceId: string | null;
  officialRevisionIds: string[];
  fields: FieldDefinition[];
  /** Profile authored as code; review status of the profile itself. */
  profileVersion: string;
}

/**
 * How a value moves from the old form's field to the new one.
 *  - carry:        same meaning; propose the old value (still needs approval)
 *  - review:       meaning or basis changed; old value shown as a suggestion only
 *  - manual_entry: new field or year-dependent value; a person must enter it
 */
export type CarryPolicy = "carry" | "review" | "manual_entry";

export type MappingReviewStatus = "candidate" | "verified" | "rejected";

export interface FieldMapping {
  mappingId: string;
  requirementId: string | null;
  /** Target (new) template and field. */
  documentTemplateId: string;
  fieldId: string;
  fieldPath: string;
  /** Source (old) template and field; null for a field that did not exist. */
  fromTemplateId: string | null;
  fromFieldId: string | null;
  carryPolicy: CarryPolicy;
  serviceType: string | null;
  jurisdiction: Jurisdiction;
  sourceReference: SourceReference | null;
  rationale: string;
  mappingVersion: number;
  validFrom: string | null;
  validTo: string | null;
  reviewStatus: MappingReviewStatus;
  proposedBy: string;
  verifiedBy: string | null;
  verifiedAt: string | null;
  /** The reviewer's note on the last decision (verification note, rejection or revocation reason). */
  reviewNote?: string | null;
}

// ── Documents and patches ─────────────────────────────────────────────

export interface ManagedDocument {
  tenantId: string;
  documentId: string;
  templateId: string;
  title: string;
  format: "xlsx" | "json";
  currentVersion: number;
  /** Fictional data only during the MVP; the UI says so. */
  synthetic: boolean;
  /** 指定権者の区分。null = 不明（自治体独自ルールがある項目は保留になる）。 */
  jurisdiction: Jurisdiction | null;
  createdBy: string;
  createdAt: string;
}

export type DocumentVersionReason = "uploaded" | "official_template" | "patch_applied" | "rollback";

export interface DocumentVersion {
  tenantId: string;
  documentId: string;
  version: number;
  contentHash: string;
  blobPath: string;
  byteLength: number;
  reason: DocumentVersionReason;
  /** Official revision this version was copied from (reason = official_template). */
  derivedFromRevisionId: string | null;
  patchIds: string[];
  createdBy: string;
  createdAt: string;
}

export const PATCH_STATUSES = [
  "DETECTED",
  "MAPPED",
  "PATCH_PROPOSED",
  "REVIEW_REQUIRED",
  "APPROVED",
  "APPLIED",
  "REJECTED",
  "ROLLED_BACK",
] as const;
export type PatchStatus = (typeof PATCH_STATUSES)[number];

export type PatchOperationKind = "set" | "clear" | "none";

export interface PatchTarget {
  fieldId: string;
  fieldPath: string;
  label: string;
}

export interface PatchOperation {
  tenantId: string;
  patchId: string;
  patchSetId: string;
  targetDocumentId: string;
  /** Version + hash the proposal was computed against. */
  targetDocumentVersion: number;
  targetDocumentHash: string;
  targetField: PatchTarget;
  operation: PatchOperationKind;
  beforeValue: FieldValue;
  afterValue: FieldValue;
  /** Old document's value, shown as a suggestion when the policy is not `carry`. */
  suggestedValue: FieldValue;
  regulatoryDiffId: string | null;
  mappingId: string | null;
  sourceReference: SourceReference | null;
  effectiveAt: string | null;
  status: PatchStatus;
  onHold: boolean;
  /** Plain-Japanese reasons a person must look at this item. */
  reviewReasons: string[];
  /** 修正理由（なぜ変わるか）— deterministic text from mapping + diff. */
  rationale: string;
  /** Reason given by a person for 却下・保留・修正. */
  decisionNote: string | null;
  /** Carry policy of the mapping at proposal time (null = no verified mapping). */
  carryPolicy: CarryPolicy | null;
  approvalStatus: "pending" | "approved" | "rejected";
  approvedBy: string | null;
  approvedAt: string | null;
  modifiedBy: string | null;
  appliedVersion: number | null;
  appliedAt: string | null;
  rolledBackVersion: number | null;
  rolledBackAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PatchSet {
  tenantId: string;
  patchSetId: string;
  updateId: string;
  /** Old filled document (data source) and new document (target). */
  sourceDocumentId: string | null;
  targetDocumentId: string;
  fromTemplateId: string | null;
  toTemplateId: string;
  serviceType: string;
  createdBy: string;
  createdAt: string;
}

/** 改定情報（画面1の 1 行）: a curated regulatory change event. */
export interface RegulatoryUpdate {
  updateId: string;
  title: string;
  /** 公表日（この MVP では通知の発出日。何の日付かは publishedAtBasis に明記）。 */
  publishedAt: string | null;
  publishedAtBasis: string | null;
  /** 適用開始日と、その根拠箇所。 */
  effectiveAt: string | null;
  effectiveAtBasis: string | null;
  serviceTypes: string[];
  jurisdiction: Jurisdiction;
  fromRevisionId: string | null;
  toRevisionId: string;
  relatedRevisionIds: string[];
  /** Template the change affects (documents built on it need action). */
  affectedTemplateIds: string[];
  summary: string;
}

// ── Evidence trail ────────────────────────────────────────────────────

export const EVIDENCE_EVENT_TYPES = [
  "source_revision_registered",
  "source_revision_superseded",
  "update_registered",
  "diff_detected",
  "mapping_proposed",
  "mapping_verified",
  "mapping_rejected",
  "mapping_revoked",
  "document_registered",
  "document_version_created",
  "patch_set_created",
  "patch_proposed",
  "patch_modified",
  "patch_approved",
  "patch_rejected",
  "patch_held",
  "patch_released",
  "patch_reopened",
  "patch_applied",
  "patch_apply_refused",
  "patch_rolled_back",
  "export_generated",
  "measurement_recorded",
] as const;
export type EvidenceEventType = (typeof EVIDENCE_EVENT_TYPES)[number];

export interface EvidenceEvent {
  tenantId: string;
  seq: number;
  eventId: string;
  type: EvidenceEventType;
  actorId: string;
  at: string;
  subjectId: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}
