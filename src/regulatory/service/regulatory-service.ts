import { CaseAccessDeniedError } from "../../access/errors.ts";
import { assertActiveMembership } from "../../access/policy.ts";
import type { StaffRole, TenantMembership, TenantMembershipDirectory } from "../../access/types.ts";
import { XLSX_MEDIA_TYPE } from "../diff/diff-engine.ts";
import { adapterFor, editLocations } from "../documents/formats.ts";
import { RegulatoryNotFoundError, RegulatoryValidationError } from "../errors.ts";
import { PLATFORM_TENANT, type EvidenceTrail } from "../evidence/evidence-trail.ts";
import { evidenceBundleJson, patchHistoryCsv, patchHistoryJson } from "../export/exporter.ts";
import { buildMeasurementReport, COUNTERS, HYPOTHESES, MEASURED_TASKS, type HypothesisId, type MeasuredTask, type MeasurementRecord, type TechnicalKpis } from "../metrics/measurement.ts";
import type { MappingEngine } from "../mapping/mapping-engine.ts";
import { pickFieldDiff, type PatchEngine } from "../patch/patch-engine.ts";
import type { SourceRegistry } from "../registry/source-registry.ts";
import { STATUS_LABEL } from "../review/workflow.ts";
import type { RegulatoryStore } from "../store/types.ts";
import {
  PATCH_STATUSES,
  type DocumentTemplate,
  type FieldMapping,
  type FieldValue,
  type Jurisdiction,
  type ManagedDocument,
  type PatchOperation,
  type PatchSet,
  type PatchStatus,
  type RegulatoryDiff,
  type RegulatoryUpdate,
  type SourceReference,
} from "../types.ts";
import { SHOGU_R8_EXPECTED_CHANGES } from "../usecases/shogu-r8.ts";
import { stableId } from "../util/text.ts";
import {
  CARRY_POLICY_LABEL,
  DIFF_KIND_LABEL,
  LEGAL_FORCE_TEXT,
  MAPPING_STATUS_LABEL,
  VERSION_REASON_LABEL,
  type DiffView,
  type MappingActionName,
  type MappingFieldView,
  type MappingReviewListView,
  type MappingReviewView,
  type DocumentView,
  type FormChangesView,
  type MeasurementKpiView,
  type MeView,
  type PatchActionName,
  type PatchItemView,
  type PatchSetView,
  type SourceLinkView,
  type UpdateDetailView,
  type UpdateDocumentView,
  type UpdateSummaryView,
} from "./views.ts";

/**
 * Role policy of the Regulatory Module, on the existing Care Ops roles
 * (TenantMembership / StaffRole; ADR 0003/0009):
 *  - read:    every active member (auditors and field staff see, never change)
 *  - prepare: dispatcher, supervisor — upload, start a migration, enter values, hold
 *  - decide:  supervisor — approve, reject, reopen, apply, roll back
 *  - measure: supervisor — record observed task timings
 * National field mappings are verified on the platform side, not by tenants.
 */
export const REGULATORY_ROLES = {
  read: ["dispatcher", "responder", "supervisor", "auditor"],
  prepare: ["dispatcher", "supervisor"],
  decide: ["supervisor"],
  measure: ["supervisor"],
} as const satisfies Record<string, readonly StaffRole[]>;
type Capability = keyof typeof REGULATORY_ROLES;

/**
 * Platform side (members of the `_platform` tenant): national field mappings
 * are proposed by the profile author and verified by a different person
 * (監修者). Office tenants never verify national mappings, and the platform
 * tenant holds no office documents.
 *  - read:   supervisor, auditor — see every mapping with its basis
 *  - review: supervisor — verify, reject, revoke
 */
export const PLATFORM_ROLES = {
  read: ["supervisor", "auditor"],
  review: ["supervisor"],
} as const satisfies Record<string, readonly StaffRole[]>;
type PlatformCapability = keyof typeof PLATFORM_ROLES;

const OPEN: readonly PatchStatus[] = ["DETECTED", "MAPPED", "PATCH_PROPOSED", "REVIEW_REQUIRED"];
const KIND_ORDER: Record<RegulatoryDiff["kind"], number> = { ADD: 0, UNKNOWN: 1, MODIFY: 2, DELETE: 3, EFFECTIVE_DATE_CHANGE: 4, RENUMBER: 5, MOVE: 6, FORMAT_ONLY: 7 };
const MAX_TEXT = 2000;

export interface FileResult {
  bytes: Uint8Array;
  fileName: string;
  mediaType: string;
}

export interface PatchActionInput {
  expectedUpdatedAt?: unknown;
  value?: unknown;
  reason?: unknown;
}

function clip(text: string | null): string | null {
  return text === null ? null : text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…（以下省略）` : text;
}

function sheetOf(location: string | null): string | null {
  if (!location) return null;
  const bang = location.indexOf("!");
  return bang > 0 ? location.slice(0, bang) : null;
}

function has(membership: TenantMembership, capability: Capability): boolean {
  return membership.roles.some((role) => (REGULATORY_ROLES[capability] as readonly string[]).includes(role));
}

function hasPlatform(membership: TenantMembership, capability: PlatformCapability): boolean {
  return membership.roles.some((role) => (PLATFORM_ROLES[capability] as readonly string[]).includes(role));
}

function text(value: unknown, name: string, max: number, required = true): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new RegulatoryValidationError(`${name}を入力してください。`);
    return null;
  }
  if (typeof value !== "string" || value.length > max) throw new RegulatoryValidationError(`${name}は ${max} 文字以内の文字列で入力してください。`);
  return value;
}

function fieldValue(value: unknown): FieldValue {
  if (value === null || typeof value === "number" || typeof value === "string") {
    if (typeof value === "string" && value.length > 1000) throw new RegulatoryValidationError("値が長すぎます。");
    if (typeof value === "number" && !Number.isFinite(value)) throw new RegulatoryValidationError("数値が正しくありません。");
    return value;
  }
  throw new RegulatoryValidationError("値は文字列または数値で入力してください。");
}

/** Safe ASCII file name part. */
function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
}

/**
 * Application service behind the HTTP API and the UI. Every call resolves the
 * caller's membership in the tenant first (the actor is never taken from the
 * request), then delegates to the engines.
 */
export class RegulatoryService {
  private readonly store: RegulatoryStore;
  private readonly registry: SourceRegistry;
  private readonly patches: PatchEngine;
  private readonly mappings: MappingEngine;
  private readonly evidence: EvidenceTrail;
  private readonly memberships: TenantMembershipDirectory;
  private readonly now: () => Date;

  constructor(options: {
    store: RegulatoryStore;
    registry: SourceRegistry;
    patches: PatchEngine;
    mappings: MappingEngine;
    evidence: EvidenceTrail;
    memberships: TenantMembershipDirectory;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.registry = options.registry;
    this.patches = options.patches;
    this.mappings = options.mappings;
    this.evidence = options.evidence;
    this.memberships = options.memberships;
    this.now = options.now ?? (() => new Date());
  }

  private async member(principalId: string, tenantId: string, capability: Capability): Promise<TenantMembership> {
    // The platform tenant reviews national rules; it holds no office documents.
    if (tenantId === PLATFORM_TENANT) throw new CaseAccessDeniedError("command_forbidden");
    const membership = await this.memberships.findByPrincipal(tenantId, principalId);
    assertActiveMembership(membership);
    if (!has(membership, capability)) throw new CaseAccessDeniedError("command_forbidden");
    return membership;
  }

  private async platformMember(principalId: string, tenantId: string, capability: PlatformCapability): Promise<TenantMembership> {
    if (tenantId !== PLATFORM_TENANT) throw new RegulatoryNotFoundError("route not found");
    const membership = await this.memberships.findByPrincipal(PLATFORM_TENANT, principalId);
    assertActiveMembership(membership);
    if (!hasPlatform(membership, capability)) throw new CaseAccessDeniedError("command_forbidden");
    return membership;
  }

  async me(principalId: string, tenantId: string): Promise<MeView> {
    if (tenantId === PLATFORM_TENANT) {
      const m = await this.platformMember(principalId, tenantId, "read");
      return { tenantId, scope: "platform", actorId: m.actorId, roles: [...m.roles], can: { prepare: false, decide: false, measure: false, reviewMappings: hasPlatform(m, "review") } };
    }
    const m = await this.member(principalId, tenantId, "read");
    return { tenantId, scope: "tenant", actorId: m.actorId, roles: [...m.roles], can: { prepare: has(m, "prepare"), decide: has(m, "decide"), measure: has(m, "measure"), reviewMappings: false } };
  }

  // ── sources ────────────────────────────────────────────────────────

  private async link(reference: SourceReference | null): Promise<SourceLinkView | null> {
    if (!reference) return null;
    const revision = await this.store.getRevision(reference.revisionId);
    const page = /^p\.(\d+)/.exec(reference.locator)?.[1];
    const isPdf = /\.pdf$/i.test(new URL(reference.url).pathname);
    return {
      title: reference.title,
      url: reference.url,
      href: isPdf && page ? `${reference.url}#page=${page}` : reference.url,
      locator: reference.locator,
      legalForce: reference.legalForce,
      legalForceLabel: LEGAL_FORCE_TEXT[reference.legalForce],
      revisionId: reference.revisionId,
      contentHash: reference.contentHash,
      retrievedAt: revision?.retrievedAt ?? null,
    };
  }

  private async revisionLink(revisionId: string, locator: string | null): Promise<SourceLinkView> {
    return (await this.link(await this.registry.reference(revisionId, locator ?? "文書全体")))!;
  }

  private async diffView(diff: RegulatoryDiff): Promise<DiffView> {
    return {
      diffId: diff.diffId,
      kind: diff.kind,
      kindLabel: DIFF_KIND_LABEL[diff.kind],
      label: diff.location.label,
      before: diff.location.before,
      after: diff.location.after,
      beforeText: clip(diff.beforeText),
      afterText: clip(diff.afterText),
      serviceTypes: diff.serviceTypes,
      requiresHumanReview: diff.requiresHumanReview,
      reviewReason: diff.reviewReason,
      count: diff.count,
      source: (await this.link(diff.sourceReference))!,
      previous: await this.link(diff.previousReference),
    };
  }

  // ── screen 1: 改定情報 ─────────────────────────────────────────────

  async listUpdates(principalId: string, tenantId: string): Promise<UpdateSummaryView[]> {
    await this.member(principalId, tenantId, "read");
    const updates = (await this.store.listUpdates()).sort((a, b) => (b.effectiveAt ?? "").localeCompare(a.effectiveAt ?? ""));
    const out: UpdateSummaryView[] = [];
    for (const update of updates) out.push(await this.updateSummary(tenantId, update));
    return out;
  }

  async getUpdate(principalId: string, tenantId: string, updateId: string, serviceType: string | null): Promise<UpdateDetailView> {
    await this.member(principalId, tenantId, "read");
    const update = await this.store.getUpdate(updateId);
    if (!update) throw new RegulatoryNotFoundError("update not found");
    const service = serviceType ?? update.serviceTypes[0] ?? "";
    if (service && !update.serviceTypes.includes(service)) throw new RegulatoryValidationError("この改定情報の対象サービスではありません。");
    const templates = await this.affectedTargetTemplates(update);
    const sheets = new Set(templates.flatMap((t) => t.fields.map((f) => sheetOf(f.fieldPath)).filter((s): s is string => Boolean(s))));
    return { ...(await this.updateSummary(tenantId, update)), serviceType: service, formChanges: await this.formChanges(update, service, sheets) };
  }

  private async affectedTargetTemplates(update: RegulatoryUpdate): Promise<DocumentTemplate[]> {
    return (await this.store.listTemplates()).filter((t) => t.officialRevisionIds.includes(update.toRevisionId));
  }

  private async updateSummary(tenantId: string, update: RegulatoryUpdate): Promise<UpdateSummaryView> {
    const documents = (await this.store.listDocuments(tenantId)).filter((d) => update.affectedTemplateIds.includes(d.templateId));
    const sets = (await this.store.listPatchSets(tenantId)).filter((s) => s.updateId === update.updateId);
    const docViews: UpdateDocumentView[] = [];
    for (const document of documents.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const set = sets.find((s) => s.sourceDocumentId === document.documentId) ?? null;
      const items = set ? await this.store.listPatches(tenantId, set.patchSetId) : [];
      const openItems = items.filter((p) => OPEN.includes(p.status)).length;
      const approvedNotApplied = items.filter((p) => p.status === "APPROVED").length;
      const appliedItems = items.filter((p) => p.status === "APPLIED").length;
      docViews.push({
        documentId: document.documentId,
        title: document.title,
        synthetic: document.synthetic,
        jurisdiction: document.jurisdiction,
        patchSetId: set?.patchSetId ?? null,
        state: !set ? "not_started" : openItems ? "in_review" : approvedNotApplied ? "ready_to_apply" : "done",
        openItems,
        approvedNotApplied,
        appliedItems,
      });
    }
    const diffs = update.fromRevisionId ? await this.store.listDiffs({ fromRevisionId: update.fromRevisionId, toRevisionId: update.toRevisionId }) : [];
    const sources: UpdateSummaryView["sources"] = [{ ...(await this.revisionLink(update.toRevisionId, null)), role: "new_form" }];
    if (update.fromRevisionId) sources.push({ ...(await this.revisionLink(update.fromRevisionId, null)), role: "old_form" });
    for (const id of update.relatedRevisionIds) sources.push({ ...(await this.revisionLink(id, null)), role: "related" });
    const affectedTemplates: UpdateSummaryView["affectedTemplates"] = [];
    for (const id of update.affectedTemplateIds) {
      const t = await this.store.getTemplate(id);
      if (t) affectedTemplates.push({ templateId: t.templateId, title: t.title });
    }
    return {
      updateId: update.updateId,
      title: update.title,
      summary: update.summary,
      publishedAt: update.publishedAt,
      publishedAtBasis: update.publishedAtBasis,
      effectiveAt: update.effectiveAt,
      effectiveAtBasis: update.effectiveAtBasis,
      serviceTypes: update.serviceTypes,
      sources,
      documents: docViews,
      unreviewedCount: docViews.reduce((n, d) => n + d.openItems, 0),
      documentsNotStarted: docViews.filter((d) => d.state === "not_started").length,
      diffCount: diffs.length,
      diffsRequiringReview: diffs.filter((d) => d.requiresHumanReview).length,
      affectedTemplates,
    };
  }

  private async formChanges(update: RegulatoryUpdate, service: string, sheets: ReadonlySet<string>): Promise<FormChangesView> {
    const diffs = update.fromRevisionId ? await this.store.listDiffs({ fromRevisionId: update.fromRevisionId, toRevisionId: update.toRevisionId }) : [];
    const related: RegulatoryDiff[] = [];
    const others = new Map<string, number>();
    let otherServiceCount = 0;
    for (const diff of diffs) {
      if (diff.serviceTypes.length && !diff.serviceTypes.includes(service)) {
        otherServiceCount += 1;
        continue;
      }
      const sheet = sheetOf(diff.location.after) ?? sheetOf(diff.location.before);
      if (diff.serviceTypes.includes(service) || (sheet && sheets.has(sheet) && diff.kind !== "FORMAT_ONLY")) {
        related.push(diff);
        continue;
      }
      const group = sheet ?? (/^シート「/.test(diff.location.label) ? "シートの追加・削除" : "その他");
      others.set(group, (others.get(group) ?? 0) + 1);
    }
    related.sort((a, b) => Number(b.serviceTypes.includes(service)) - Number(a.serviceTypes.includes(service)) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    const views: DiffView[] = [];
    for (const d of related) views.push(await this.diffView(d));
    return {
      related: views,
      others: [...others].map(([group, count]) => ({ group, count })).sort((a, b) => b.count - a.count),
      otherCount: [...others.values()].reduce((a, b) => a + b, 0),
      otherServiceCount,
    };
  }

  // ── documents ──────────────────────────────────────────────────────

  private async documentView(document: ManagedDocument): Promise<DocumentView> {
    const template = await this.store.getTemplate(document.templateId);
    const versions = await this.store.listDocumentVersions(document.tenantId, document.documentId);
    return {
      documentId: document.documentId,
      templateId: document.templateId,
      templateTitle: template?.title ?? document.templateId,
      title: document.title,
      format: document.format,
      synthetic: document.synthetic,
      jurisdiction: document.jurisdiction,
      currentVersion: document.currentVersion,
      createdBy: document.createdBy,
      createdAt: document.createdAt,
      versions: versions.map((v) => ({
        version: v.version,
        reason: v.reason,
        reasonLabel: VERSION_REASON_LABEL[v.reason],
        contentHash: v.contentHash,
        byteLength: v.byteLength,
        createdBy: v.createdBy,
        createdAt: v.createdAt,
        patchIds: v.patchIds,
        derivedFromRevisionId: v.derivedFromRevisionId,
      })),
    };
  }

  async listDocuments(principalId: string, tenantId: string): Promise<DocumentView[]> {
    await this.member(principalId, tenantId, "read");
    const out: DocumentView[] = [];
    for (const d of (await this.store.listDocuments(tenantId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))) out.push(await this.documentView(d));
    return out;
  }

  /**
   * Upload of a filled document. The MVP accepts fictional data only: the
   * uploader must confirm it, and the document is marked synthetic.
   */
  async uploadDocument(
    principalId: string,
    tenantId: string,
    input: { templateId: unknown; title: unknown; jurisdiction: unknown; syntheticConfirmed: unknown; bytes: Uint8Array },
  ): Promise<DocumentView> {
    const m = await this.member(principalId, tenantId, "prepare");
    if (input.syntheticConfirmed !== true) throw new RegulatoryValidationError("MVP の検証では架空のデータだけを扱えます。実在の利用者・職員の情報が含まれていないことを確認してください。");
    const templateId = text(input.templateId, "様式", 64)!;
    const title = text(input.title, "書類名", 200)!;
    const raw = text(input.jurisdiction, "指定権者", 32, false);
    let jurisdiction: Jurisdiction | null = null;
    if (raw && raw !== "unknown") {
      if (!/^local:[0-9]{6}$/.test(raw)) throw new RegulatoryValidationError("指定権者は地方公共団体コード（6桁）で指定してください。");
      jurisdiction = raw as Jurisdiction;
    }
    const document = await this.patches.registerUploadedDocument(tenantId, { templateId, title, bytes: input.bytes, synthetic: true, jurisdiction }, m.actorId);
    return this.documentView(document);
  }

  async documentFile(principalId: string, tenantId: string, documentId: string, version: number | null): Promise<FileResult> {
    const m = await this.member(principalId, tenantId, "read");
    const { document, version: v, bytes } = await this.patches.readVersion(tenantId, documentId, version ?? undefined);
    await this.evidence.record(tenantId, "export_generated", m.actorId, documentId, { kind: "document", version: v.version, contentHash: v.contentHash });
    const ext = document.format === "xlsx" ? "xlsx" : "json";
    return {
      bytes,
      fileName: `${slug(document.templateId)}_${slug(document.documentId)}_v${v.version}.${ext}`,
      mediaType: document.format === "xlsx" ? XLSX_MEDIA_TYPE : "application/json; charset=utf-8",
    };
  }

  /** Official originals referenced by an update (immutable, verified by hash on read). */
  async sourceOriginal(principalId: string, tenantId: string, revisionId: string): Promise<FileResult> {
    const m = await this.member(principalId, tenantId, "read");
    const referenced = (await this.store.listUpdates()).some((u) => u.toRevisionId === revisionId || u.fromRevisionId === revisionId || u.relatedRevisionIds.includes(revisionId));
    if (!referenced) throw new RegulatoryNotFoundError("revision not found");
    const revision = (await this.store.getRevision(revisionId))!;
    const bytes = await this.registry.readOriginal(revisionId);
    await this.evidence.record(tenantId, "export_generated", m.actorId, revisionId, { kind: "official_original", contentHash: revision.contentHash });
    const name = new URL(revision.retrievedFrom).pathname.split("/").pop() || "original";
    return { bytes, fileName: `${revision.contentHash.slice(0, 12)}_${slug(name)}`, mediaType: revision.mediaType || "application/octet-stream" };
  }

  // ── screen 2: 変更箇所の確認 ──────────────────────────────────────

  async startMigration(principalId: string, tenantId: string, input: { updateId: unknown; sourceDocumentId: unknown; serviceType: unknown }): Promise<PatchSetView> {
    const m = await this.member(principalId, tenantId, "prepare");
    const { patchSet } = await this.patches.proposeMigration(
      tenantId,
      { updateId: text(input.updateId, "改定情報", 128)!, sourceDocumentId: text(input.sourceDocumentId, "書類", 128)!, serviceType: text(input.serviceType, "サービス", 64)! },
      m.actorId,
    );
    return this.patchSetView(m, patchSet);
  }

  async listPatchSets(principalId: string, tenantId: string): Promise<Array<{ patchSetId: string; updateId: string; serviceType: string; sourceDocumentId: string | null; targetDocumentId: string; createdAt: string }>> {
    await this.member(principalId, tenantId, "read");
    return (await this.store.listPatchSets(tenantId)).map((s) => ({ patchSetId: s.patchSetId, updateId: s.updateId, serviceType: s.serviceType, sourceDocumentId: s.sourceDocumentId, targetDocumentId: s.targetDocumentId, createdAt: s.createdAt }));
  }

  async getPatchSet(principalId: string, tenantId: string, patchSetId: string): Promise<PatchSetView> {
    const m = await this.member(principalId, tenantId, "read");
    const patchSet = await this.store.getPatchSet(tenantId, patchSetId);
    if (!patchSet) throw new RegulatoryNotFoundError("patch set not found");
    return this.patchSetView(m, patchSet);
  }

  private allowedActions(m: TenantMembership, p: PatchOperation): PatchActionName[] {
    const prepare = has(m, "prepare");
    const decide = has(m, "decide");
    const out: PatchActionName[] = [];
    if (prepare && !p.onHold && (p.status === "PATCH_PROPOSED" || p.status === "REVIEW_REQUIRED") && p.carryPolicy !== null) out.push("modify");
    if (decide && !p.onHold && p.status === "PATCH_PROPOSED") out.push("approve");
    if (decide && (OPEN.includes(p.status) || p.status === "APPROVED")) out.push("reject");
    if (prepare && (OPEN.includes(p.status) || p.status === "APPROVED")) out.push(p.onHold ? "release" : "hold");
    if (decide && (p.status === "REJECTED" || p.status === "APPROVED")) out.push("reopen");
    if (decide && p.status === "APPLIED") out.push("rollback");
    return out;
  }

  private async patchSetView(m: TenantMembership, patchSet: PatchSet): Promise<PatchSetView> {
    const tenantId = patchSet.tenantId;
    const update = await this.store.getUpdate(patchSet.updateId);
    if (!update) throw new RegulatoryNotFoundError("update not found");
    const target = await this.store.getDocument(tenantId, patchSet.targetDocumentId);
    if (!target) throw new RegulatoryNotFoundError("document not found");
    const source = patchSet.sourceDocumentId ? await this.store.getDocument(tenantId, patchSet.sourceDocumentId) : null;
    const template = (await this.store.getTemplate(patchSet.toTemplateId))!;
    const current = await this.patches.readVersion(tenantId, target.documentId);
    const opened = adapterFor(template.format).open(current.bytes);
    const patches = (await this.store.listPatches(tenantId, patchSet.patchSetId)).sort(
      (a, b) => template.fields.findIndex((f) => f.fieldId === a.targetField.fieldId) - template.fields.findIndex((f) => f.fieldId === b.targetField.fieldId),
    );
    const items: PatchItemView[] = [];
    for (const patch of patches) {
      const mapping = patch.mappingId ? await this.store.getMapping(patch.mappingId) : null;
      const diff = patch.regulatoryDiffId ? await this.store.getDiff(patch.regulatoryDiffId) : null;
      const field = template.fields.find((f) => f.fieldId === patch.targetField.fieldId);
      items.push({
        patch,
        statusLabel: patch.onHold ? `${STATUS_LABEL[patch.status]}・保留中` : STATUS_LABEL[patch.status],
        policyLabel: patch.carryPolicy ? CARRY_POLICY_LABEL[patch.carryPolicy] : null,
        displayAfter: patch.afterValue ?? patch.suggestedValue,
        source: await this.link(patch.sourceReference),
        diff: diff ? await this.diffView(diff) : null,
        mapping: mapping ? { mappingId: mapping.mappingId, reviewStatus: mapping.reviewStatus, verifiedBy: mapping.verifiedBy, verifiedAt: mapping.verifiedAt, rationale: mapping.rationale } : null,
        allowedActions: this.allowedActions(m, patch),
        choices: field?.constraint.enumRange ? opened.allowedValues(field.constraint.enumRange).slice(0, 200) : [],
      });
    }
    const counts = Object.fromEntries(PATCH_STATUSES.map((s) => [s, patches.filter((p) => p.status === s).length])) as Record<PatchStatus, number>;
    const sheets = new Set(template.fields.map((f) => sheetOf(f.fieldPath)).filter((s): s is string => Boolean(s)));
    return {
      patchSetId: patchSet.patchSetId,
      updateId: update.updateId,
      updateTitle: update.title,
      effectiveAt: update.effectiveAt,
      serviceType: patchSet.serviceType,
      createdBy: patchSet.createdBy,
      createdAt: patchSet.createdAt,
      sourceDocument: source ? await this.documentView(source) : null,
      targetDocument: await this.documentView(target),
      items,
      counts,
      heldCount: patches.filter((p) => p.onHold).length,
      readyToApply: patches.filter((p) => p.status === "APPROVED" && !p.onHold).length,
      formChanges: await this.formChanges(update, patchSet.serviceType, sheets),
    };
  }

  /** 承認・却下・保留・修正・再検討・取り消し on one item. */
  async act(principalId: string, tenantId: string, patchId: string, action: PatchActionName, input: PatchActionInput): Promise<PatchOperation> {
    const needs: Capability = action === "modify" || action === "hold" || action === "release" ? "prepare" : "decide";
    const m = await this.member(principalId, tenantId, needs);
    if (action === "rollback") return (await this.patches.rollback(tenantId, patchId, m.actorId, text(input.reason, "取り消しの理由", 1000)!)).patch;
    const expected = text(input.expectedUpdatedAt, "expectedUpdatedAt", 64)!;
    switch (action) {
      case "approve":
        return this.patches.approve(tenantId, patchId, m.actorId, expected);
      case "reject":
        return this.patches.reject(tenantId, patchId, m.actorId, text(input.reason, "却下の理由", 1000)!, expected);
      case "hold":
        return this.patches.setHold(tenantId, patchId, m.actorId, true, text(input.reason, "保留の理由", 1000)!, expected);
      case "release":
        return this.patches.setHold(tenantId, patchId, m.actorId, false, null, expected);
      case "reopen":
        return this.patches.reopen(tenantId, patchId, m.actorId, text(input.reason, "再検討の理由", 1000)!, expected);
      case "modify":
        return this.patches.modify(tenantId, patchId, fieldValue(input.value), m.actorId, expected, text(input.reason, "修正の理由", 1000, false));
    }
    throw new RegulatoryValidationError("unknown action");
  }

  // ── screen 3: 承認・出力 ──────────────────────────────────────────

  async apply(principalId: string, tenantId: string, patchSetId: string, patchIds: unknown): Promise<{ version: number | null; applied: number; skipped: Array<{ patchId: string; reason: string }> }> {
    const m = await this.member(principalId, tenantId, "decide");
    if (patchIds !== undefined && (!Array.isArray(patchIds) || patchIds.length > 500 || patchIds.some((id) => typeof id !== "string" || id.length > 128))) {
      throw new RegulatoryValidationError("patchIds が正しくありません。");
    }
    const result = await this.patches.apply(tenantId, patchSetId, m.actorId, patchIds ? { patchIds: patchIds as string[] } : {});
    return { version: result.version?.version ?? null, applied: result.applied.length, skipped: result.skipped };
  }

  async historyExport(principalId: string, tenantId: string, patchSetId: string, format: "csv" | "json"): Promise<FileResult> {
    const m = await this.member(principalId, tenantId, "read");
    const view = await this.getPatchSet(principalId, tenantId, patchSetId);
    await this.evidence.record(tenantId, "export_generated", m.actorId, patchSetId, { kind: `history_${format}` });
    const base = `history_${slug(patchSetId)}`;
    return format === "csv"
      ? { bytes: new TextEncoder().encode(patchHistoryCsv(view)), fileName: `${base}.csv`, mediaType: "text/csv; charset=utf-8" }
      : { bytes: new TextEncoder().encode(patchHistoryJson(view, this.now())), fileName: `${base}.json`, mediaType: "application/json; charset=utf-8" };
  }

  /** Evidence bundle: every event about this patch set, its documents and the national basis it relied on. */
  async evidenceExport(principalId: string, tenantId: string, patchSetId: string): Promise<FileResult> {
    const m = await this.member(principalId, tenantId, "read");
    const view = await this.getPatchSet(principalId, tenantId, patchSetId);
    const subjects = new Set<string>([patchSetId, view.targetDocument.documentId, ...(view.sourceDocument ? [view.sourceDocument.documentId] : []), ...view.items.map((i) => i.patch.patchId)]);
    const tenantEvents = await this.store.listEvidence(tenantId, { subjectIds: [...subjects] });
    const update = (await this.store.getUpdate(view.updateId))!;
    const platformSubjects = new Set<string>([
      ...view.items.flatMap((i) => (i.mapping ? [i.mapping.mappingId] : [])),
      update.updateId,
      update.toRevisionId,
      ...(update.fromRevisionId ? [update.fromRevisionId, `${update.fromRevisionId}..${update.toRevisionId}`] : []),
      ...update.relatedRevisionIds,
    ]);
    const platformEvents = await this.store.listEvidence(PLATFORM_TENANT, { subjectIds: [...platformSubjects] });
    const revisions = [];
    for (const id of [update.toRevisionId, update.fromRevisionId, ...update.relatedRevisionIds]) {
      const r = id ? await this.store.getRevision(id) : null;
      if (r) revisions.push({ revisionId: r.revisionId, url: r.retrievedFrom, contentHash: r.contentHash, retrievedAt: r.retrievedAt, publishedAt: r.publishedAt, promulgatedAt: r.promulgatedAt, effectiveAt: r.effectiveAt });
    }
    await this.evidence.record(tenantId, "export_generated", m.actorId, patchSetId, { kind: "evidence_bundle", tenantEvents: tenantEvents.length, platformEvents: platformEvents.length });
    const bytes = new TextEncoder().encode(
      evidenceBundleJson({
        generatedAt: this.now().toISOString(),
        generatedBy: m.actorId,
        view,
        revisions,
        tenantEvents,
        platformEvents,
        tenantChain: await this.evidence.verify(tenantId),
        platformChain: await this.evidence.verify(PLATFORM_TENANT),
      }),
    );
    return { bytes, fileName: `evidence_${slug(patchSetId)}.json`, mediaType: "application/json; charset=utf-8" };
  }

  // ── platform: 対応関係の確認（全国共通・監修者） ─────────────────────

  private fieldView(template: DocumentTemplate, fieldId: string): MappingFieldView | null {
    const field = template.fields.find((f) => f.fieldId === fieldId);
    if (!field) return null;
    return {
      templateId: template.templateId,
      templateTitle: template.title,
      fieldId: field.fieldId,
      label: field.label,
      fieldPath: field.fieldPath,
      officialLabels: field.anchors.map((a) => ({ ref: a.ref, text: a.text })),
      note: field.note,
    };
  }

  private mappingActions(m: TenantMembership, mapping: FieldMapping): { allowed: MappingActionName[]; blocked: string | null } {
    if (!hasPlatform(m, "review")) return { allowed: [], blocked: null };
    if (mapping.reviewStatus === "verified") return { allowed: ["revoke", "reject"], blocked: null };
    if (mapping.reviewStatus === "rejected") return { allowed: [], blocked: null };
    if (mapping.proposedBy === m.actorId) return { allowed: ["reject"], blocked: "提案者本人のため、確認済みにはできません（別の確認者が確認します）。" };
    if (!mapping.sourceReference) return { allowed: ["reject"], blocked: "根拠資料が対応付けられていないため、確認済みにはできません。" };
    return { allowed: ["verify", "reject"], blocked: null };
  }

  private async mappingView(m: TenantMembership, mapping: FieldMapping, diffsFor: (templateId: string) => Promise<RegulatoryDiff[]>): Promise<MappingReviewView | null> {
    const target = await this.store.getTemplate(mapping.documentTemplateId);
    if (!target) return null;
    const targetField = this.fieldView(target, mapping.fieldId);
    if (!targetField) return null;
    const fromTemplate = mapping.fromTemplateId ? await this.store.getTemplate(mapping.fromTemplateId) : null;
    const from = fromTemplate && mapping.fromFieldId ? this.fieldView(fromTemplate, mapping.fromFieldId) : null;
    const requirement = mapping.requirementId ? ((await this.store.listRequirements()).find((r) => r.requirementId === mapping.requirementId) ?? null) : null;
    const field = target.fields.find((f) => f.fieldId === mapping.fieldId)!;
    const diff = pickFieldDiff(await diffsFor(target.templateId), [field.fieldPath, ...field.anchors.map((a) => a.ref)]);
    const actions = this.mappingActions(m, mapping);
    return {
      mappingId: mapping.mappingId,
      mappingVersion: mapping.mappingVersion,
      reviewStatus: mapping.reviewStatus,
      statusLabel: MAPPING_STATUS_LABEL[mapping.reviewStatus],
      carryPolicy: mapping.carryPolicy,
      policyLabel: CARRY_POLICY_LABEL[mapping.carryPolicy],
      rationale: mapping.rationale,
      target: targetField,
      from,
      requirement: requirement ? { requirementId: requirement.requirementId, summary: requirement.summary, locator: requirement.locator } : null,
      source: await this.link(mapping.sourceReference),
      diff: diff ? await this.diffView(diff) : null,
      jurisdiction: mapping.jurisdiction,
      serviceType: mapping.serviceType,
      validFrom: mapping.validFrom,
      validTo: mapping.validTo,
      proposedBy: mapping.proposedBy,
      verifiedBy: mapping.verifiedBy,
      verifiedAt: mapping.verifiedAt,
      reviewNote: mapping.reviewNote ?? null,
      allowedActions: actions.allowed,
      blockedReason: actions.blocked,
    };
  }

  /** Every national/local field mapping with its official basis, for the platform reviewer. */
  async listMappingsForReview(principalId: string, tenantId: string): Promise<MappingReviewListView> {
    const m = await this.platformMember(principalId, tenantId, "read");
    const updates = await this.store.listUpdates();
    const diffCache = new Map<string, RegulatoryDiff[]>();
    const diffsFor = async (templateId: string) => {
      if (!diffCache.has(templateId)) {
        const template = await this.store.getTemplate(templateId);
        const out: RegulatoryDiff[] = [];
        for (const u of updates) {
          if (u.fromRevisionId && template?.officialRevisionIds.includes(u.toRevisionId)) out.push(...(await this.store.listDiffs({ fromRevisionId: u.fromRevisionId, toRevisionId: u.toRevisionId })));
        }
        diffCache.set(templateId, out);
      }
      return diffCache.get(templateId)!;
    };
    const templates = new Map((await this.store.listTemplates()).map((t) => [t.templateId, t]));
    const order = (mapping: FieldMapping) => templates.get(mapping.documentTemplateId)?.fields.findIndex((f) => f.fieldId === mapping.fieldId) ?? -1;
    const all = (await this.store.listMappings()).sort((a, b) => a.documentTemplateId.localeCompare(b.documentTemplateId) || order(a) - order(b) || a.mappingId.localeCompare(b.mappingId));
    const views: MappingReviewView[] = [];
    for (const mapping of all) {
      const view = await this.mappingView(m, mapping, diffsFor);
      if (view) views.push(view);
    }
    return {
      mappings: views,
      counts: { candidate: all.filter((x) => x.reviewStatus === "candidate").length, verified: all.filter((x) => x.reviewStatus === "verified").length, rejected: all.filter((x) => x.reviewStatus === "rejected").length },
    };
  }

  /** 確認済みにする・却下・確認の取り消し (four-eyes against the proposer is enforced by the engine). */
  async reviewMapping(principalId: string, tenantId: string, mappingId: string, action: MappingActionName, input: Record<string, unknown>): Promise<FieldMapping> {
    const m = await this.platformMember(principalId, tenantId, "review");
    const expected = input.expectedVersion;
    if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 1) throw new RegulatoryValidationError("expectedVersion が正しくありません。");
    switch (action) {
      case "verify":
        return this.mappings.verify(mappingId, m.actorId, expected, text(input.note, "確認メモ", 1000, false));
      case "reject":
        return this.mappings.reject(mappingId, m.actorId, expected, text(input.reason, "却下の理由", 1000)!);
      case "revoke":
        return this.mappings.revoke(mappingId, m.actorId, expected, text(input.reason, "取り消しの理由", 1000)!);
    }
    throw new RegulatoryValidationError("unknown action");
  }

  // ── measurement (指示書 §16) ──────────────────────────────────────

  async recordTiming(principalId: string, tenantId: string, input: Record<string, unknown>): Promise<MeasurementRecord> {
    const m = await this.member(principalId, tenantId, "measure");
    const task = input.task;
    const mode = input.mode;
    const durationMs = input.durationMs;
    if (typeof task !== "string" || !(MEASURED_TASKS as readonly string[]).includes(task)) throw new RegulatoryValidationError("計測項目が正しくありません。");
    if (mode !== "baseline" && mode !== "mvp") throw new RegulatoryValidationError("計測区分は baseline か mvp です。");
    if (typeof durationMs !== "number" || !Number.isInteger(durationMs) || durationMs <= 0 || durationMs > 7 * 24 * 3600_000) throw new RegulatoryValidationError("所要時間（ミリ秒）が正しくありません。");
    const counters: Record<string, number> = {};
    const rawCounters = (input.counters ?? {}) as Record<string, unknown>;
    if (typeof rawCounters !== "object" || Array.isArray(rawCounters)) throw new RegulatoryValidationError("counters が正しくありません。");
    for (const [k, v] of Object.entries(rawCounters)) {
      if (!(COUNTERS as readonly string[]).includes(k) || typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 10_000) throw new RegulatoryValidationError("counters が正しくありません。");
      counters[k] = v;
    }
    const at = this.now().toISOString();
    const record: MeasurementRecord = {
      kind: "task_timing",
      tenantId,
      recordId: stableId("meas", tenantId, m.actorId, at, task, mode),
      sessionId: text(input.sessionId, "sessionId", 64, false) ?? "default",
      mode,
      task: task as MeasuredTask,
      durationMs,
      counters,
      source: "observed",
      actorId: m.actorId,
      recordedAt: at,
      note: text(input.note, "メモ", 500, false),
    };
    await this.store.appendMeasurement(record);
    await this.evidence.record(tenantId, "measurement_recorded", m.actorId, record.recordId, { task, mode, durationMs });
    return record;
  }

  /**
   * A CPF/PSF observation for one hypothesis (H1–H6): from a customer
   * interview, a usage log review or direct observation. The note is the
   * evidence; the report only counts verdicts, it never infers them.
   */
  async recordObservation(principalId: string, tenantId: string, input: Record<string, unknown>): Promise<MeasurementRecord> {
    const m = await this.member(principalId, tenantId, "measure");
    const hypothesisId = input.hypothesisId;
    if (typeof hypothesisId !== "string" || !Object.hasOwn(HYPOTHESES, hypothesisId)) throw new RegulatoryValidationError("仮説は H1〜H6 のいずれかです。");
    const verdict = input.verdict;
    if (verdict !== "supports" && verdict !== "refutes" && verdict !== "unclear") throw new RegulatoryValidationError("判定は supports / refutes / unclear のいずれかです。");
    const source = input.source;
    if (source !== "interview" && source !== "usage_log" && source !== "observation") throw new RegulatoryValidationError("根拠は interview / usage_log / observation のいずれかです。");
    const note = text(input.note, "観察内容", 1000)!;
    const at = this.now().toISOString();
    const record: MeasurementRecord = {
      kind: "hypothesis_observation",
      tenantId,
      recordId: stableId("obs", tenantId, m.actorId, at, hypothesisId),
      hypothesisId: hypothesisId as HypothesisId,
      verdict,
      source,
      note,
      actorId: m.actorId,
      recordedAt: at,
    };
    await this.store.appendMeasurement(record);
    await this.evidence.record(tenantId, "measurement_recorded", m.actorId, record.recordId, { hypothesisId, verdict, source });
    return record;
  }

  /** Technical KPIs are recomputed from the stored versions and evidence, never assumed. */
  async measurementReport(principalId: string, tenantId: string): Promise<MeasurementKpiView> {
    await this.member(principalId, tenantId, "read");
    const kpis = await this.technicalKpis(tenantId);
    const updates = await this.store.listUpdates();
    const diffs: RegulatoryDiff[] = [];
    for (const u of updates) if (u.fromRevisionId) diffs.push(...(await this.store.listDiffs({ fromRevisionId: u.fromRevisionId, toRevisionId: u.toRevisionId })));
    const expectedChanges = SHOGU_R8_EXPECTED_CHANGES.map((e) => ({ id: e.id, description: e.description, detected: diffs.some((d) => e.matches(d)) }));
    kpis.verifiedChangeRecall = diffs.length ? { detected: expectedChanges.filter((e) => e.detected).length, expected: expectedChanges.length } : null;
    return {
      report: buildMeasurementReport(await this.store.listMeasurements(tenantId), kpis),
      recallBasis: "Recall の分母は、開発者が令和６年度・令和８年度の公式様式を開いて確認した変更点です（独立した正解データではありません）。介護実務者による確認で追加・修正する必要があります。",
      expectedChanges,
    };
  }

  private async technicalKpis(tenantId: string): Promise<TechnicalKpis> {
    let unintended = 0;
    for (const document of await this.store.listDocuments(tenantId)) {
      const template = await this.store.getTemplate(document.templateId);
      if (!template) continue;
      const adapter = adapterFor(template.format);
      const versions = await this.store.listDocumentVersions(tenantId, document.documentId);
      for (const v of versions) {
        if (v.reason !== "patch_applied" && v.reason !== "rollback") continue;
        const prev = versions.find((x) => x.version === v.version - 1);
        if (!prev) continue;
        const before = (await this.patches.readVersion(tenantId, document.documentId, prev.version)).bytes;
        const after = (await this.patches.readVersion(tenantId, document.documentId, v.version)).bytes;
        const allowed = new Set<string>();
        for (const patchId of v.patchIds) {
          const p = await this.store.getPatch(tenantId, patchId);
          const f = p ? template.fields.find((x) => x.fieldId === p.targetField.fieldId) : null;
          if (f) for (const loc of editLocations(f)) allowed.add(loc);
        }
        const changed = adapter.changedLocations(before, after);
        unintended += changed.values.filter((x) => !allowed.has(x)).length + changed.formulas.length + changed.styles.length + changed.otherParts.length;
      }
    }
    const events = await this.store.listEvidence(tenantId);
    const appliedEvents = events.filter((e) => e.type === "patch_applied");
    const unapproved = appliedEvents.filter((e) => !e.data.approvedBy || !e.data.approvedAt).length;
    const withEvidence = appliedEvents.filter((e) => e.data.sourceReference && e.data.rationale).length;
    return { verifiedChangeRecall: null, unintendedFieldChanges: unintended, unapprovedAutoApplied: unapproved, evidenceCoverage: { withEvidence, applied: appliedEvents.length } };
  }
}
