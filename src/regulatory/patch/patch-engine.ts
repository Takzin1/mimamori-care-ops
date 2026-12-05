import { adapterFor, editLocations, normalizeFieldValue, validateFieldValue, type FieldEdit, type OpenedDocument } from "../documents/formats.ts";
import { RegulatoryConflictError, RegulatoryNotFoundError, RegulatoryValidationError, UnsafeDocumentError } from "../errors.ts";
import type { EvidenceTrail } from "../evidence/evidence-trail.ts";
import type { MappingEngine } from "../mapping/mapping-engine.ts";
import { verifyTemplate } from "../mapping/template-verify.ts";
import { openWorkbook, parseRange, splitSheetRef } from "../parsers/xlsx.ts";
import type { BlobStore } from "../registry/blob-store.ts";
import type { SourceRegistry } from "../registry/source-registry.ts";
import { assertTransition } from "../review/workflow.ts";
import type { RegulatoryStore } from "../store/types.ts";
import type {
  DocumentTemplate,
  DocumentVersion,
  FieldDefinition,
  FieldMapping,
  FieldValue,
  Jurisdiction,
  ManagedDocument,
  PatchOperation,
  PatchSet,
  RegulatoryDiff,
  RegulatoryUpdate,
} from "../types.ts";
import { normalizeForCompare, sha256Hex, stableId } from "../util/text.ts";

export interface ApplyResult {
  version: DocumentVersion | null;
  applied: PatchOperation[];
  skipped: Array<{ patchId: string; reason: "already_applied" | "not_approved" | "on_hold" | "reopened" }>;
}

function sameValue(a: FieldValue, b: FieldValue): boolean {
  if (a === null || b === null) return a === b;
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  return normalizeForCompare(String(a)) === normalizeForCompare(String(b)) && String(a).trim() === String(b).trim();
}

/** Does the diff's after-side location include `path` (`Sheet!A1`)? */
export function diffCovers(diff: RegulatoryDiff, path: string): boolean {
  const location = diff.location.after;
  if (!location || !location.includes("!")) return false;
  const bang = location.indexOf("!");
  const sheet = location.slice(0, bang);
  const target = splitSheetRef(path);
  if (sheet !== target.sheet) return false;
  const { row, col } = (() => {
    const r = parseRange(target.ref);
    return { row: r.top, col: r.left };
  })();
  return location
    .slice(bang + 1)
    .split(/\s+/)
    .filter(Boolean)
    .some((ref) => {
      try {
        const r = parseRange(ref);
        return row >= r.top && row <= r.bottom && col >= r.left && col <= r.right;
      } catch {
        return false;
      }
    });
}

const DIFF_PRIORITY: Record<RegulatoryDiff["kind"], number> = { ADD: 0, UNKNOWN: 1, MODIFY: 2, EFFECTIVE_DATE_CHANGE: 3, DELETE: 4, RENUMBER: 5, MOVE: 6, FORMAT_ONLY: 7 };

/** Number of cells a diff's location covers (bulk diffs such as 「数式の変更 N 件」 cover many). */
function diffSpan(diff: RegulatoryDiff): number {
  const location = diff.location.after ?? "";
  const bang = location.indexOf("!");
  if (bang < 0) return Number.MAX_SAFE_INTEGER;
  let cells = 0;
  for (const ref of location.slice(bang + 1).split(/\s+/).filter(Boolean)) {
    try {
      const r = parseRange(ref);
      cells += (r.bottom - r.top + 1) * (r.right - r.left + 1);
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  }
  return cells;
}

/**
 * The diff shown next to a field: the most specific one covering the field or
 * its label (fewest cells), then by kind. A bulk change that merely spans the
 * cell must not stand in for the field's own change.
 */
export function pickFieldDiff(diffs: RegulatoryDiff[], anchors: string[]): RegulatoryDiff | null {
  return (
    diffs
      .filter((d) => anchors.some((p) => diffCovers(d, p)))
      .map((d) => ({ d, span: diffSpan(d) }))
      .sort((a, b) => a.span - b.span || DIFF_PRIORITY[a.d.kind] - DIFF_PRIORITY[b.d.kind])[0]?.d ?? null
  );
}

/**
 * Document Patch Engine — minimal, reversible changes to a document.
 *
 * - Never regenerates a document: edits only the declared input cells
 *   (or JSON leaves) and proves after writing that nothing else changed
 *   (values, formulas, styles, other package parts).
 * - Only verified mappings produce a proposed value; nothing is written
 *   without an approval, and approval and application are separate steps.
 * - Every write creates a new immutable version; earlier versions (including
 *   the official template and the uploaded original) stay retrievable.
 * - Before writing, the target value and the document's history are checked;
 *   if the document changed outside the patch flow after approval, the item
 *   goes back to review. Applying twice is a no-op. Each item can be undone.
 */
export class PatchEngine {
  private readonly store: RegulatoryStore;
  private readonly blobs: BlobStore;
  private readonly registry: SourceRegistry;
  private readonly mappings: MappingEngine;
  private readonly evidence: EvidenceTrail;
  private readonly now: () => Date;

  constructor(options: { store: RegulatoryStore; blobs: BlobStore; registry: SourceRegistry; mappings: MappingEngine; evidence: EvidenceTrail; now?: () => Date }) {
    this.store = options.store;
    this.blobs = options.blobs;
    this.registry = options.registry;
    this.mappings = options.mappings;
    this.evidence = options.evidence;
    this.now = options.now ?? (() => new Date());
  }

  // ── documents ──────────────────────────────────────────────────────

  private async template(templateId: string): Promise<DocumentTemplate> {
    return this.mappings.requireTemplate(templateId);
  }

  /** Validates an uploaded file (limits, macros, official layout) and stores it as version 1. */
  async registerUploadedDocument(
    tenantId: string,
    input: { templateId: string; title: string; bytes: Uint8Array; synthetic: boolean; jurisdiction: Jurisdiction | null },
    actorId: string,
  ): Promise<ManagedDocument> {
    const template = await this.template(input.templateId);
    const warnings = this.validateUpload(template, input.bytes);
    return this.createDocument(tenantId, { ...input, format: template.format, reason: "uploaded", derivedFromRevisionId: null, warnings }, actorId);
  }

  /**
   * A person uploads an edited copy of a managed document (outside the patch
   * flow). Approved but unapplied items computed against the older version go
   * back to review when applied.
   */
  async uploadNewVersion(tenantId: string, documentId: string, bytes: Uint8Array, actorId: string): Promise<DocumentVersion> {
    const current = await this.readVersion(tenantId, documentId);
    const template = await this.template(current.document.templateId);
    const warnings = this.validateUpload(template, bytes);
    return this.commitVersion(current.document, current.version, bytes, "uploaded", [], actorId, { warnings });
  }

  /** Limits, macros, package structure and the official layout (label anchors). */
  private validateUpload(template: DocumentTemplate, bytes: Uint8Array): string[] {
    try {
      const warnings = adapterFor(template.format).open(bytes).warnings;
      if (template.format === "xlsx") {
        const issues = verifyTemplate(template, openWorkbook(bytes));
        if (issues.length) throw new RegulatoryValidationError(`公式様式（${template.title}）と項目の位置が一致しません（${issues.length} 件）。様式を作り替えていないか確認してください。`);
      }
      return warnings;
    } catch (failure) {
      if (failure instanceof UnsafeDocumentError) throw new RegulatoryValidationError(`ファイルを安全に読み取れませんでした（${failure.reason}）。`);
      throw failure;
    }
  }

  /** A fresh copy of an official form (pinned by revision and hash) as version 1. */
  async createFromOfficialTemplate(
    tenantId: string,
    input: { templateId: string; revisionId: string; title: string; synthetic: boolean; jurisdiction: Jurisdiction | null; documentId?: string },
    actorId: string,
  ): Promise<ManagedDocument> {
    const template = await this.template(input.templateId);
    if (!template.officialRevisionIds.includes(input.revisionId)) throw new RegulatoryValidationError("この様式プロファイルが確認済みの公式版ではありません。");
    const bytes = await this.registry.readOriginal(input.revisionId);
    return this.createDocument(tenantId, { ...input, bytes, format: template.format, reason: "official_template", derivedFromRevisionId: input.revisionId, warnings: [] }, actorId);
  }

  private async createDocument(
    tenantId: string,
    input: { documentId?: string; templateId: string; title: string; bytes: Uint8Array; synthetic: boolean; jurisdiction: Jurisdiction | null; format: "xlsx" | "json"; reason: DocumentVersion["reason"]; derivedFromRevisionId: string | null; warnings: string[] },
    actorId: string,
  ): Promise<ManagedDocument> {
    if (!input.title.trim() || input.title.length > 200) throw new RegulatoryValidationError("書類名を200文字以内で入力してください。");
    const at = this.now().toISOString();
    const documentId = input.documentId ?? stableId("doc", tenantId, input.templateId, sha256Hex(input.bytes), at);
    const blob = await this.blobs.put(input.bytes);
    const document: ManagedDocument = {
      tenantId,
      documentId,
      templateId: input.templateId,
      title: input.title.trim(),
      format: input.format,
      currentVersion: 1,
      synthetic: input.synthetic,
      jurisdiction: input.jurisdiction,
      createdBy: actorId,
      createdAt: at,
    };
    const version: DocumentVersion = {
      tenantId,
      documentId,
      version: 1,
      contentHash: blob.hash,
      blobPath: blob.path,
      byteLength: input.bytes.byteLength,
      reason: input.reason,
      derivedFromRevisionId: input.derivedFromRevisionId,
      patchIds: [],
      createdBy: actorId,
      createdAt: at,
    };
    await this.store.insertDocument(document);
    await this.store.insertDocumentVersion(version);
    await this.evidence.record(tenantId, "document_registered", actorId, documentId, { templateId: input.templateId, reason: input.reason, contentHash: blob.hash, derivedFromRevisionId: input.derivedFromRevisionId, synthetic: input.synthetic, warnings: input.warnings });
    return document;
  }

  async readVersion(tenantId: string, documentId: string, versionNumber?: number): Promise<{ document: ManagedDocument; version: DocumentVersion; bytes: Uint8Array }> {
    const document = await this.store.getDocument(tenantId, documentId);
    if (!document) throw new RegulatoryNotFoundError("document not found");
    const version = await this.store.getDocumentVersion(tenantId, documentId, versionNumber ?? document.currentVersion);
    if (!version) throw new RegulatoryNotFoundError("document version not found");
    const bytes = await this.blobs.get(version.blobPath);
    if (sha256Hex(bytes) !== version.contentHash) throw new RegulatoryConflictError("document_hash_mismatch", "保存されている書類が記録と一致しません。");
    return { document, version, bytes };
  }

  // ── proposals ──────────────────────────────────────────────────────

  /**
   * Migration of a filled old-form document onto the new official form:
   * a fresh copy of the new official file is the target, and each field gets
   * one patch item driven only by a verified mapping.
   */
  async proposeMigration(
    tenantId: string,
    input: { updateId: string; sourceDocumentId: string; serviceType: string },
    actorId: string,
  ): Promise<{ patchSet: PatchSet; patches: PatchOperation[]; targetDocument: ManagedDocument }> {
    const update = await this.store.getUpdate(input.updateId);
    if (!update) throw new RegulatoryNotFoundError("update not found");
    if (!update.serviceTypes.includes(input.serviceType)) throw new RegulatoryValidationError("この改定情報の対象サービスではありません。");
    const source = await this.readVersion(tenantId, input.sourceDocumentId);
    if (!update.affectedTemplateIds.includes(source.document.templateId)) throw new RegulatoryValidationError("この改定情報の対象となる様式の書類ではありません。");
    const toTemplate = (await this.store.listTemplates()).find((t) => t.officialRevisionIds.includes(update.toRevisionId));
    if (!toTemplate) throw new RegulatoryValidationError("改定後の様式プロファイルが登録されていません。");

    const patchSetId = stableId("pset", tenantId, update.updateId, input.sourceDocumentId, input.serviceType);
    let patchSet = await this.store.getPatchSet(tenantId, patchSetId);
    let targetDocument: ManagedDocument;
    if (patchSet) {
      targetDocument = (await this.store.getDocument(tenantId, patchSet.targetDocumentId))!;
    } else {
      targetDocument = await this.createFromOfficialTemplate(
        tenantId,
        {
          templateId: toTemplate.templateId,
          revisionId: update.toRevisionId,
          title: `${source.document.title}（${toTemplate.title.replace(/^（[^）]*）/, "")}へ移行）`.slice(0, 200),
          synthetic: source.document.synthetic,
          jurisdiction: source.document.jurisdiction,
          documentId: stableId("doc", patchSetId, "target"),
        },
        actorId,
      );
      patchSet = {
        tenantId,
        patchSetId,
        updateId: update.updateId,
        sourceDocumentId: input.sourceDocumentId,
        targetDocumentId: targetDocument.documentId,
        fromTemplateId: source.document.templateId,
        toTemplateId: toTemplate.templateId,
        serviceType: input.serviceType,
        createdBy: actorId,
        createdAt: this.now().toISOString(),
      };
      await this.store.insertPatchSet(patchSet);
      await this.evidence.record(tenantId, "patch_set_created", actorId, patchSetId, { updateId: update.updateId, sourceDocumentId: input.sourceDocumentId, targetDocumentId: targetDocument.documentId, toRevisionId: update.toRevisionId, serviceType: input.serviceType });
    }

    const fromTemplate = await this.template(source.document.templateId);
    const target = await this.readVersion(tenantId, targetDocument.documentId);
    const adapter = adapterFor(toTemplate.format);
    const targetDoc = adapter.open(target.bytes);
    const sourceDoc = adapterFor(fromTemplate.format).open(source.bytes);
    const diffs = update.fromRevisionId ? await this.store.listDiffs({ fromRevisionId: update.fromRevisionId, toRevisionId: update.toRevisionId }) : [];

    const patches: PatchOperation[] = [];
    for (const field of toTemplate.fields) {
      if (field.serviceTypes.length && !field.serviceTypes.includes(input.serviceType)) continue;
      const draft = await this.draftPatch({ tenantId, patchSet, update, field, fromTemplate, toTemplate, sourceDoc, targetDoc, target, diffs, actorId, jurisdiction: source.document.jurisdiction });
      if (!draft) continue;
      const existing = await this.store.getPatch(tenantId, draft.patchId);
      if (existing && (existing.status === "DETECTED" || existing.status === "MAPPED") && draft.status !== existing.status) {
        // A mapping was verified since: re-propose this item.
        assertTransition(existing, "propose");
        const next = { ...draft, createdAt: existing.createdAt, onHold: existing.onHold };
        await this.store.updatePatch(next, { updatedAt: existing.updatedAt, status: existing.status });
        await this.evidence.record(tenantId, "patch_proposed", actorId, next.patchId, this.patchEvidence(next));
        patches.push(next);
        continue;
      }
      const { created, patch } = await this.store.insertPatch(draft);
      if (created) await this.evidence.record(tenantId, "patch_proposed", actorId, patch.patchId, this.patchEvidence(patch));
      patches.push(patch);
    }
    return { patchSet, patches, targetDocument };
  }

  private async draftPatch(ctx: {
    tenantId: string;
    patchSet: PatchSet;
    update: RegulatoryUpdate;
    field: FieldDefinition;
    fromTemplate: DocumentTemplate;
    toTemplate: DocumentTemplate;
    sourceDoc: OpenedDocument;
    targetDoc: OpenedDocument;
    target: { version: DocumentVersion };
    diffs: RegulatoryDiff[];
    actorId: string;
    jurisdiction: Jurisdiction | null;
  }): Promise<PatchOperation | null> {
    const { field } = ctx;
    const at = this.now().toISOString();
    const resolution = await this.mappings.resolve(ctx.toTemplate.templateId, field.fieldId, { jurisdiction: ctx.jurisdiction, at: ctx.update.effectiveAt, serviceType: ctx.patchSet.serviceType });
    const anchors = [field.fieldPath, ...field.anchors.map((a) => a.ref)];
    const diff = pickFieldDiff(ctx.diffs, anchors);
    const beforeValue = ctx.targetDoc.read(field);
    const base = {
      tenantId: ctx.tenantId,
      patchId: stableId("patch", ctx.patchSet.patchSetId, field.fieldId),
      patchSetId: ctx.patchSet.patchSetId,
      targetDocumentId: ctx.patchSet.targetDocumentId,
      targetDocumentVersion: ctx.target.version.version,
      targetDocumentHash: ctx.target.version.contentHash,
      targetField: { fieldId: field.fieldId, fieldPath: field.fieldPath, label: field.label },
      beforeValue,
      regulatoryDiffId: diff?.diffId ?? null,
      effectiveAt: ctx.update.effectiveAt,
      onHold: false,
      decisionNote: null,
      approvalStatus: "pending" as const,
      approvedBy: null,
      approvedAt: null,
      modifiedBy: null,
      appliedVersion: null,
      appliedAt: null,
      rolledBackVersion: null,
      rolledBackAt: null,
      createdAt: at,
      updatedAt: at,
    };
    const diffReasons = diff?.requiresHumanReview && diff.reviewReason ? [`様式の変更：${diff.reviewReason}`] : [];

    if (resolution.status === "jurisdiction_unknown") {
      return { ...base, operation: "none", afterValue: null, suggestedValue: null, mappingId: null, carryPolicy: null, sourceReference: diff?.sourceReference ?? null, status: "DETECTED", onHold: true, reviewReasons: ["指定権者（自治体）が不明で、自治体独自の取扱いがある項目のため保留しています。"], rationale: `「${field.label}」には自治体ごとの取扱いが登録されています。提出先の自治体が確認できるまで書き換えません。` };
    }
    if (resolution.status === "none") {
      return { ...base, operation: "none", afterValue: null, suggestedValue: null, mappingId: null, carryPolicy: null, sourceReference: diff?.sourceReference ?? null, status: "DETECTED", reviewReasons: ["この項目の対応関係が登録されていません。", ...diffReasons], rationale: `「${field.label}」の旧様式との対応関係が登録されていないため、書き換えません。` };
    }
    const mapping: FieldMapping = resolution.mapping;
    const fromField = mapping.fromFieldId ? ctx.fromTemplate.fields.find((f) => f.fieldId === mapping.fromFieldId) ?? null : null;
    if (mapping.fromFieldId && mapping.fromTemplateId !== ctx.fromTemplate.templateId) {
      throw new RegulatoryValidationError("対応関係の移行元様式が書類の様式と一致しません。");
    }
    const oldValue = fromField ? normalizeFieldValue(fromField, ctx.sourceDoc.read(fromField)) : null;
    const reference = mapping.sourceReference ?? diff?.sourceReference ?? null;
    if (resolution.status === "candidate") {
      return { ...base, operation: "none", afterValue: null, suggestedValue: oldValue, mappingId: mapping.mappingId, carryPolicy: null, sourceReference: reference, status: "MAPPED", reviewReasons: ["対応関係が未確認（候補）です。確認されるまで書き換えません。", ...diffReasons], rationale: `対応関係の候補：${mapping.rationale}` };
    }
    const note = field.note ? [field.note] : [];
    if (mapping.carryPolicy === "carry") {
      if (oldValue === null) return null; // nothing to carry; the field stays as in the official form
      const problems = validateFieldValue(field, oldValue, ctx.targetDoc);
      const fromLabel = fromField?.label ?? field.label;
      const rationale = `改定後の公式様式に切り替えるため、旧様式の「${fromLabel}」の記入内容を「${field.label}」へ転記します。対応関係：${mapping.rationale}`;
      if (problems.length) {
        return { ...base, operation: "set", afterValue: null, suggestedValue: oldValue, mappingId: mapping.mappingId, carryPolicy: "carry", sourceReference: reference, status: "REVIEW_REQUIRED", reviewReasons: [...problems.map((p) => `旧様式の値をそのまま使えません：${p}`), ...diffReasons, ...note], rationale };
      }
      return { ...base, operation: "set", afterValue: oldValue, suggestedValue: oldValue, mappingId: mapping.mappingId, carryPolicy: "carry", sourceReference: reference, status: "PATCH_PROPOSED", reviewReasons: [...diffReasons, ...note], rationale };
    }
    const policyText = mapping.carryPolicy === "review" ? "旧様式の値は参考表示です。新しい様式に合うか確認して値を確定してください。" : "新しく入力が必要な項目です。";
    return {
      ...base,
      operation: "set",
      afterValue: null,
      suggestedValue: oldValue,
      mappingId: mapping.mappingId,
      carryPolicy: mapping.carryPolicy,
      sourceReference: reference,
      status: "REVIEW_REQUIRED",
      reviewReasons: [policyText, ...(oldValue !== null ? validateFieldValue(field, oldValue, ctx.targetDoc).map((p) => `旧様式の値について：${p}`) : []), ...diffReasons, ...note],
      rationale: `「${field.label}」：${mapping.rationale}`,
    };
  }

  private patchEvidence(patch: PatchOperation): Record<string, unknown> {
    return {
      patchSetId: patch.patchSetId,
      documentId: patch.targetDocumentId,
      documentVersion: patch.targetDocumentVersion,
      field: patch.targetField,
      status: patch.status,
      beforeValue: patch.beforeValue,
      afterValue: patch.afterValue,
      suggestedValue: patch.suggestedValue,
      mappingId: patch.mappingId,
      regulatoryDiffId: patch.regulatoryDiffId,
      sourceReference: patch.sourceReference,
      rationale: patch.rationale,
    };
  }

  // ── review actions ─────────────────────────────────────────────────

  async requirePatch(tenantId: string, patchId: string): Promise<PatchOperation> {
    const patch = await this.store.getPatch(tenantId, patchId);
    if (!patch) throw new RegulatoryNotFoundError("patch not found");
    return patch;
  }

  /** Strictly increasing per item, so the CAS on `updatedAt` always sees a change. */
  private tick(previous: string): string {
    return new Date(Math.max(this.now().getTime(), Date.parse(previous) + 1)).toISOString();
  }

  private async save(prev: PatchOperation, next: PatchOperation, type: Parameters<EvidenceTrail["record"]>[1], actorId: string, extra: Record<string, unknown> = {}) {
    await this.store.updatePatch(next, { updatedAt: prev.updatedAt, status: prev.status });
    await this.evidence.record(prev.tenantId, type, actorId, prev.patchId, { ...this.patchEvidence(next), previousStatus: prev.status, ...extra });
    return next;
  }

  private checkFresh(patch: PatchOperation, expectedUpdatedAt: string) {
    if (patch.updatedAt !== expectedUpdatedAt) throw new RegulatoryConflictError("patch_status_changed", "他の人が先に更新しました。画面を読み込み直してください。");
  }

  private async fieldOf(patch: PatchOperation): Promise<{ field: FieldDefinition; document: ManagedDocument; opened: OpenedDocument }> {
    const target = await this.readVersion(patch.tenantId, patch.targetDocumentId);
    const template = await this.template(target.document.templateId);
    const field = template.fields.find((f) => f.fieldId === patch.targetField.fieldId);
    if (!field) throw new RegulatoryConflictError("template_mismatch", "様式プロファイルに項目がありません。");
    return { field, document: target.document, opened: adapterFor(template.format).open(target.bytes) };
  }

  /** 修正: a person sets the value (validated against the official template). */
  async modify(tenantId: string, patchId: string, rawValue: FieldValue, actorId: string, expectedUpdatedAt: string, note: string | null = null): Promise<PatchOperation> {
    const patch = await this.requirePatch(tenantId, patchId);
    this.checkFresh(patch, expectedUpdatedAt);
    if (!patch.mappingId || patch.carryPolicy === null) throw new RegulatoryConflictError("mapping_not_verified", "確認済みの対応関係がない項目は修正できません。");
    assertTransition(patch, "modify");
    const { field, opened } = await this.fieldOf(patch);
    const value = normalizeFieldValue(field, rawValue);
    if (value === null) throw new RegulatoryValidationError("値を入力してください。空欄のままにする場合は「却下」を選んでください。");
    const problems = validateFieldValue(field, value, opened);
    if (problems.length) throw new RegulatoryValidationError(problems.join(" "));
    const next: PatchOperation = {
      ...patch,
      operation: "set",
      afterValue: value,
      status: "PATCH_PROPOSED",
      modifiedBy: actorId,
      decisionNote: note,
      approvalStatus: "pending",
      approvedBy: null,
      approvedAt: null,
      updatedAt: this.tick(patch.updatedAt),
    };
    return this.save(patch, next, "patch_modified", actorId, { note });
  }

  /** 承認: the item may be written. Writing is a separate step (apply). */
  async approve(tenantId: string, patchId: string, actorId: string, expectedUpdatedAt: string): Promise<PatchOperation> {
    const patch = await this.requirePatch(tenantId, patchId);
    this.checkFresh(patch, expectedUpdatedAt);
    assertTransition(patch, "approve");
    await this.requireVerifiedMapping(patch);
    if (patch.operation !== "set" || patch.afterValue === null) throw new RegulatoryValidationError("変更後の値がない項目は承認できません。");
    const { field, opened } = await this.fieldOf(patch);
    const problems = validateFieldValue(field, patch.afterValue, opened);
    if (problems.length) throw new RegulatoryValidationError(problems.join(" "));
    const at = this.tick(patch.updatedAt);
    const next: PatchOperation = { ...patch, status: "APPROVED", approvalStatus: "approved", approvedBy: actorId, approvedAt: at, updatedAt: at };
    return this.save(patch, next, "patch_approved", actorId);
  }

  /** 却下: the field is left as in the official form; the reason is recorded. */
  async reject(tenantId: string, patchId: string, actorId: string, reason: string, expectedUpdatedAt: string): Promise<PatchOperation> {
    const patch = await this.requirePatch(tenantId, patchId);
    this.checkFresh(patch, expectedUpdatedAt);
    assertTransition(patch, "reject");
    if (!reason.trim()) throw new RegulatoryValidationError("却下の理由を入力してください。");
    const at = this.tick(patch.updatedAt);
    const next: PatchOperation = { ...patch, status: "REJECTED", approvalStatus: "rejected", approvedBy: null, approvedAt: null, decisionNote: reason.trim().slice(0, 1000), updatedAt: at };
    return this.save(patch, next, "patch_rejected", actorId, { reason: next.decisionNote });
  }

  /** 保留 / 保留解除. */
  async setHold(tenantId: string, patchId: string, actorId: string, hold: boolean, reason: string | null, expectedUpdatedAt: string): Promise<PatchOperation> {
    const patch = await this.requirePatch(tenantId, patchId);
    this.checkFresh(patch, expectedUpdatedAt);
    assertTransition(patch, hold ? "hold" : "release");
    if (hold && !reason?.trim()) throw new RegulatoryValidationError("保留の理由を入力してください。");
    const next: PatchOperation = { ...patch, onHold: hold, decisionNote: hold ? reason!.trim().slice(0, 1000) : patch.decisionNote, updatedAt: this.tick(patch.updatedAt) };
    return this.save(patch, next, hold ? "patch_held" : "patch_released", actorId, { reason });
  }

  /** 再検討: a rejected or approved item goes back to review. */
  async reopen(tenantId: string, patchId: string, actorId: string, reason: string, expectedUpdatedAt: string): Promise<PatchOperation> {
    const patch = await this.requirePatch(tenantId, patchId);
    this.checkFresh(patch, expectedUpdatedAt);
    assertTransition(patch, "reopen");
    return this.reopenInternal(patch, actorId, reason);
  }

  /**
   * Back to review. With `rebase`, the item is re-anchored to the document as
   * it is now (version, hash, current value), so the reviewer sees what is in
   * the document today and a renewed approval can be applied.
   */
  private async reopenInternal(
    patch: PatchOperation,
    actorId: string,
    reason: string,
    rebase: { version: number; hash: string; beforeValue: FieldValue } | null = null,
  ): Promise<PatchOperation> {
    const next: PatchOperation = {
      ...patch,
      ...(rebase ? { targetDocumentVersion: rebase.version, targetDocumentHash: rebase.hash, beforeValue: rebase.beforeValue } : {}),
      status: "REVIEW_REQUIRED",
      approvalStatus: "pending",
      approvedBy: null,
      approvedAt: null,
      reviewReasons: [reason, ...patch.reviewReasons.filter((r) => r !== reason)],
      updatedAt: this.tick(patch.updatedAt),
    };
    return this.save(patch, next, "patch_reopened", actorId, { reason, rebasedTo: rebase?.version ?? null });
  }

  private async requireVerifiedMapping(patch: PatchOperation): Promise<FieldMapping> {
    const mapping = patch.mappingId ? await this.store.getMapping(patch.mappingId) : null;
    if (!mapping || mapping.reviewStatus !== "verified") throw new RegulatoryConflictError("mapping_not_verified", "確認済みの対応関係がないため、書類を書き換えられません。");
    return mapping;
  }

  // ── apply / rollback ───────────────────────────────────────────────

  /** Writes approved items of a patch set into a new document version. */
  async apply(tenantId: string, patchSetId: string, actorId: string, options: { patchIds?: readonly string[] } = {}): Promise<ApplyResult> {
    const patchSet = await this.store.getPatchSet(tenantId, patchSetId);
    if (!patchSet) throw new RegulatoryNotFoundError("patch set not found");
    const current = await this.readVersion(tenantId, patchSet.targetDocumentId);
    const template = await this.template(current.document.templateId);
    const adapter = adapterFor(template.format);
    const opened = adapter.open(current.bytes);
    const history = await this.store.listDocumentVersions(tenantId, patchSet.targetDocumentId);
    const all = await this.store.listPatches(tenantId, patchSetId);
    const wanted = options.patchIds ? all.filter((p) => options.patchIds!.includes(p.patchId)) : all;
    if (options.patchIds && wanted.length !== options.patchIds.length) throw new RegulatoryNotFoundError("patch not found in this set");

    const result: ApplyResult = { version: null, applied: [], skipped: [] };
    const ready: Array<{ patch: PatchOperation; field: FieldDefinition }> = [];
    for (const patch of wanted) {
      if (patch.status === "APPLIED") {
        result.skipped.push({ patchId: patch.patchId, reason: "already_applied" });
        continue;
      }
      if (patch.status !== "APPROVED") {
        if (options.patchIds) result.skipped.push({ patchId: patch.patchId, reason: "not_approved" });
        continue;
      }
      if (patch.onHold) {
        result.skipped.push({ patchId: patch.patchId, reason: "on_hold" });
        continue;
      }
      const field = template.fields.find((f) => f.fieldId === patch.targetField.fieldId);
      const refusal = await this.applyRefusal(patch, field ?? null, opened, history);
      if (refusal) {
        await this.evidence.record(tenantId, "patch_apply_refused", actorId, patch.patchId, { reason: refusal.reason, detail: refusal.message, documentVersion: current.version.version });
        await this.reopenInternal(patch, actorId, refusal.message, field ? { version: current.version.version, hash: current.version.contentHash, beforeValue: opened.read(field) } : null);
        result.skipped.push({ patchId: patch.patchId, reason: "reopened" });
        continue;
      }
      ready.push({ patch, field: field! });
    }
    if (ready.length === 0) return result;

    const edits: FieldEdit[] = ready.map(({ patch, field }) => ({ field, value: patch.afterValue }));
    const nextBytes = adapter.write(current.bytes, edits);
    this.assertOnlyTargetsChanged(adapter, current.bytes, nextBytes, edits);

    const version = await this.commitVersion(current.document, current.version, nextBytes, "patch_applied", ready.map((r) => r.patch.patchId), actorId);
    const at = this.now().toISOString();
    for (const { patch } of ready) {
      const next: PatchOperation = { ...patch, status: "APPLIED", appliedVersion: version.version, appliedAt: at, updatedAt: this.tick(patch.updatedAt) };
      await this.store.updatePatch(next, { updatedAt: patch.updatedAt, status: patch.status });
      await this.evidence.record(tenantId, "patch_applied", actorId, patch.patchId, {
        ...this.patchEvidence(next),
        approvedBy: patch.approvedBy,
        approvedAt: patch.approvedAt,
        fromVersion: current.version.version,
        toVersion: version.version,
        fromHash: current.version.contentHash,
        toHash: version.contentHash,
      });
      result.applied.push(next);
    }
    result.version = version;
    return result;
  }

  private async applyRefusal(
    patch: PatchOperation,
    field: FieldDefinition | null,
    opened: OpenedDocument,
    history: DocumentVersion[],
  ): Promise<{ reason: string; message: string } | null> {
    if (!field) return { reason: "template_mismatch", message: "様式プロファイルに項目がないため反映できません。" };
    const mapping = patch.mappingId ? await this.store.getMapping(patch.mappingId) : null;
    if (!mapping || mapping.reviewStatus !== "verified") return { reason: "mapping_not_verified", message: "承認後に対応関係の確認が取り消されたため、再確認が必要です。" };
    const base = history.find((v) => v.version === patch.targetDocumentVersion);
    if (!base || base.contentHash !== patch.targetDocumentHash) return { reason: "document_hash_mismatch", message: "提案時の書類と記録が一致しないため、再確認が必要です。" };
    const outside = history.filter((v) => v.version > patch.targetDocumentVersion && v.reason !== "patch_applied" && v.reason !== "rollback");
    if (outside.length) return { reason: "document_version_stale", message: "承認後に書類が別の手段で更新されたため、再確認が必要です。" };
    if (!sameValue(opened.read(field), patch.beforeValue)) return { reason: "target_value_changed", message: "承認後に対象欄の値が変わっているため、再確認が必要です。" };
    for (const path of editLocations(field)) {
      if (opened.isFormula(path)) return { reason: "target_cell_has_formula", message: "対象欄が数式になっているため書き換えできません。" };
    }
    return null;
  }

  private assertOnlyTargetsChanged(adapter: ReturnType<typeof adapterFor>, before: Uint8Array, after: Uint8Array, edits: readonly FieldEdit[]) {
    const allowed = new Set(edits.flatMap(({ field }) => editLocations(field)));
    const changed = adapter.changedLocations(before, after);
    const unexpected = changed.values.filter((p) => !allowed.has(p));
    if (unexpected.length || changed.formulas.length || changed.styles.length || changed.otherParts.length) {
      throw new RegulatoryConflictError(
        "unintended_change",
        `対象外の箇所が変わるため反映を中止しました（値 ${unexpected.length}・数式 ${changed.formulas.length}・書式 ${changed.styles.length}・その他 ${changed.otherParts.length}）。`,
      );
    }
    const reopened = adapter.open(after);
    for (const { field, value } of edits) {
      if (!sameValue(reopened.read(field), value)) throw new RegulatoryConflictError("unintended_change", `「${field.label}」に意図した値が書き込まれませんでした。`);
    }
  }

  private async commitVersion(
    document: ManagedDocument,
    base: DocumentVersion,
    bytes: Uint8Array,
    reason: DocumentVersion["reason"],
    patchIds: string[],
    actorId: string,
    extra: Record<string, unknown> = {},
  ): Promise<DocumentVersion> {
    const blob = await this.blobs.put(bytes);
    const version: DocumentVersion = {
      tenantId: document.tenantId,
      documentId: document.documentId,
      version: base.version + 1,
      contentHash: blob.hash,
      blobPath: blob.path,
      byteLength: bytes.byteLength,
      reason,
      derivedFromRevisionId: null,
      patchIds,
      createdBy: actorId,
      createdAt: this.now().toISOString(),
    };
    // CAS first: a concurrent writer loses here and nothing is recorded twice.
    await this.store.advanceDocumentVersion(document.tenantId, document.documentId, base.version, version.version);
    await this.store.insertDocumentVersion(version);
    await this.evidence.record(document.tenantId, "document_version_created", actorId, document.documentId, { version: version.version, reason, contentHash: blob.hash, previousHash: base.contentHash, patchIds, ...extra });
    return version;
  }

  /** Undoes one applied item: restores its previous value in a new version. */
  async rollback(tenantId: string, patchId: string, actorId: string, reason: string): Promise<{ version: DocumentVersion; patch: PatchOperation }> {
    const patch = await this.requirePatch(tenantId, patchId);
    assertTransition(patch, "rollback");
    if (!reason.trim()) throw new RegulatoryValidationError("取り消しの理由を入力してください。");
    const current = await this.readVersion(tenantId, patch.targetDocumentId);
    const template = await this.template(current.document.templateId);
    const field = template.fields.find((f) => f.fieldId === patch.targetField.fieldId);
    if (!field) throw new RegulatoryConflictError("template_mismatch", "様式プロファイルに項目がありません。");
    const adapter = adapterFor(template.format);
    if (!sameValue(adapter.open(current.bytes).read(field), patch.afterValue)) {
      throw new RegulatoryConflictError("target_value_changed", "反映後に対象欄の値が変わっているため、自動では取り消せません。");
    }
    const edits: FieldEdit[] = [{ field, value: patch.beforeValue }];
    const nextBytes = adapter.write(current.bytes, edits);
    this.assertOnlyTargetsChanged(adapter, current.bytes, nextBytes, edits);
    const version = await this.commitVersion(current.document, current.version, nextBytes, "rollback", [patchId], actorId);
    const at = this.tick(patch.updatedAt);
    const next: PatchOperation = { ...patch, status: "ROLLED_BACK", rolledBackVersion: version.version, rolledBackAt: at, decisionNote: reason.trim().slice(0, 1000), updatedAt: at };
    await this.store.updatePatch(next, { updatedAt: patch.updatedAt, status: patch.status });
    await this.evidence.record(tenantId, "patch_rolled_back", actorId, patchId, { ...this.patchEvidence(next), reason: next.decisionNote, fromVersion: current.version.version, toVersion: version.version });
    return { version, patch: next };
  }
}
