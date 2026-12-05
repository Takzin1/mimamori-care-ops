import { RegulatoryConflictError, RegulatoryNotFoundError, RegulatoryValidationError } from "../errors.ts";
import { PLATFORM_TENANT, type EvidenceTrail } from "../evidence/evidence-trail.ts";
import { openWorkbook } from "../parsers/xlsx.ts";
import type { SourceRegistry } from "../registry/source-registry.ts";
import type { RegulatoryStore } from "../store/types.ts";
import type { CarryPolicy, DocumentTemplate, FieldMapping, Jurisdiction } from "../types.ts";
import { stableId } from "../util/text.ts";
import { verifyTemplate, type TemplateIssue } from "./template-verify.ts";

export interface MappingProposal {
  documentTemplateId: string;
  fieldId: string;
  fromTemplateId: string | null;
  fromFieldId: string | null;
  carryPolicy: CarryPolicy;
  requirementId: string | null;
  rationale: string;
  serviceType?: string | null;
  jurisdiction?: Jurisdiction;
  validFrom?: string | null;
  validTo?: string | null;
}

export type MappingResolution =
  | { status: "verified"; mapping: FieldMapping }
  | { status: "candidate"; mapping: FieldMapping }
  | { status: "none" }
  /** Local rules exist for this field but the document's jurisdiction is not known: hold. */
  | { status: "jurisdiction_unknown"; localMappings: FieldMapping[] };

/**
 * Mapping Engine: Source → Provision → Requirement → Template → Field.
 *
 * Mappings are proposed (by a person, a deterministic rule or an LLM assist)
 * as `candidate`, and only a *different* person can verify them. Only
 * verified mappings may drive a patch. National and local (自治体) rules are
 * kept apart; when local rules exist and the jurisdiction is unknown the field
 * is held instead of guessed.
 */
export class MappingEngine {
  private readonly store: RegulatoryStore;
  private readonly registry: SourceRegistry;
  private readonly evidence: EvidenceTrail;
  private readonly now: () => Date;

  constructor(options: { store: RegulatoryStore; registry: SourceRegistry; evidence: EvidenceTrail; now?: () => Date }) {
    this.store = options.store;
    this.registry = options.registry;
    this.evidence = options.evidence;
    this.now = options.now ?? (() => new Date());
  }

  /** Stores a template profile after checking it against every pinned official revision. */
  async installTemplate(template: DocumentTemplate): Promise<{ issues: TemplateIssue[] }> {
    const issues: TemplateIssue[] = [];
    if (template.format === "xlsx") {
      for (const revisionId of template.officialRevisionIds) {
        const workbook = openWorkbook(await this.registry.readOriginal(revisionId));
        issues.push(...verifyTemplate(template, workbook));
      }
    }
    if (issues.length) throw new RegulatoryValidationError(`様式プロファイルが公式ファイルと一致しません（${issues.length} 件）。`);
    await this.store.putTemplate(template);
    return { issues };
  }

  async requireTemplate(templateId: string): Promise<DocumentTemplate> {
    const template = await this.store.getTemplate(templateId);
    if (!template) throw new RegulatoryNotFoundError("template not found");
    return template;
  }

  async propose(proposal: MappingProposal, actorId: string): Promise<FieldMapping> {
    const target = await this.requireTemplate(proposal.documentTemplateId);
    const field = target.fields.find((f) => f.fieldId === proposal.fieldId);
    if (!field) throw new RegulatoryValidationError("対象の項目が様式にありません。");
    if (proposal.fromTemplateId) {
      const from = await this.requireTemplate(proposal.fromTemplateId);
      if (proposal.fromFieldId && !from.fields.some((f) => f.fieldId === proposal.fromFieldId)) throw new RegulatoryValidationError("移行元の項目が旧様式にありません。");
    }
    if (proposal.carryPolicy === "carry" && !proposal.fromFieldId) throw new RegulatoryValidationError("転記元のない項目は carry にできません。");
    if (!proposal.rationale.trim()) throw new RegulatoryValidationError("対応関係の理由を記載してください。");
    const jurisdiction = proposal.jurisdiction ?? "national";
    const requirement = proposal.requirementId ? (await this.store.listRequirements()).find((r) => r.requirementId === proposal.requirementId) : null;
    if (proposal.requirementId && !requirement) throw new RegulatoryValidationError("根拠の要件が登録されていません。");
    const latest = requirement ? await this.registry.latest(requirement.sourceId) : null;
    const mappingId = stableId("map", proposal.documentTemplateId, proposal.fieldId, proposal.fromTemplateId, proposal.fromFieldId, jurisdiction, proposal.serviceType ?? null);
    const existing = await this.store.getMapping(mappingId);
    if (existing) return existing;
    const mapping: FieldMapping = {
      mappingId,
      requirementId: proposal.requirementId,
      documentTemplateId: proposal.documentTemplateId,
      fieldId: proposal.fieldId,
      fieldPath: field.fieldPath,
      fromTemplateId: proposal.fromTemplateId,
      fromFieldId: proposal.fromFieldId,
      carryPolicy: proposal.carryPolicy,
      serviceType: proposal.serviceType ?? null,
      jurisdiction,
      sourceReference: requirement && latest ? await this.registry.reference(latest.revisionId, requirement.locator) : null,
      rationale: proposal.rationale,
      mappingVersion: 1,
      validFrom: proposal.validFrom ?? requirement?.validFrom ?? null,
      validTo: proposal.validTo ?? requirement?.validTo ?? null,
      reviewStatus: "candidate",
      proposedBy: actorId,
      verifiedBy: null,
      verifiedAt: null,
    };
    await this.store.putMapping(mapping, null);
    await this.evidence.record(PLATFORM_TENANT, "mapping_proposed", actorId, mappingId, { fieldId: mapping.fieldId, fromFieldId: mapping.fromFieldId, carryPolicy: mapping.carryPolicy, sourceReference: mapping.sourceReference });
    return mapping;
  }

  private async requireMapping(mappingId: string, expectedVersion: number): Promise<FieldMapping> {
    const mapping = await this.store.getMapping(mappingId);
    if (!mapping) throw new RegulatoryNotFoundError("mapping not found");
    if (mapping.mappingVersion !== expectedVersion) throw new RegulatoryConflictError("mapping_status_changed", "他の人が先に更新しました。画面を読み込み直してください。");
    return mapping;
  }

  private async save(next: FieldMapping, expectedVersion: number): Promise<FieldMapping> {
    try {
      await this.store.putMapping(next, expectedVersion);
    } catch (failure) {
      if (failure instanceof RegulatoryConflictError) throw new RegulatoryConflictError("mapping_status_changed", "他の人が先に更新しました。画面を読み込み直してください。");
      throw failure;
    }
    return next;
  }

  /**
   * 確認: a person other than the proposer confirms the correspondence and
   * its official basis. Only verified mappings may drive a patch.
   */
  async verify(mappingId: string, actorId: string, expectedVersion: number, note: string | null = null): Promise<FieldMapping> {
    const mapping = await this.requireMapping(mappingId, expectedVersion);
    if (mapping.reviewStatus !== "candidate") throw new RegulatoryConflictError("mapping_status_changed", "確認待ちの対応関係ではありません。");
    if (mapping.proposedBy === actorId) throw new RegulatoryConflictError("self_verification", "提案者本人は対応関係を確認済みにできません。");
    if (!mapping.sourceReference) throw new RegulatoryValidationError("根拠資料のない対応関係は確認済みにできません。");
    const next: FieldMapping = { ...mapping, reviewStatus: "verified", verifiedBy: actorId, verifiedAt: this.now().toISOString(), mappingVersion: mapping.mappingVersion + 1, reviewNote: note };
    await this.save(next, expectedVersion);
    await this.evidence.record(PLATFORM_TENANT, "mapping_verified", actorId, mappingId, { fieldId: next.fieldId, carryPolicy: next.carryPolicy, mappingVersion: next.mappingVersion, sourceReference: next.sourceReference, note });
    return next;
  }

  /** 却下: the correspondence is wrong. A rejected mapping never drives a patch. */
  async reject(mappingId: string, actorId: string, expectedVersion: number, reason: string): Promise<FieldMapping> {
    if (!reason.trim()) throw new RegulatoryValidationError("却下の理由を入力してください。");
    const mapping = await this.requireMapping(mappingId, expectedVersion);
    if (mapping.reviewStatus === "rejected") throw new RegulatoryConflictError("mapping_status_changed", "すでに却下されています。");
    const next: FieldMapping = { ...mapping, reviewStatus: "rejected", verifiedBy: actorId, verifiedAt: this.now().toISOString(), mappingVersion: mapping.mappingVersion + 1, reviewNote: reason };
    await this.save(next, expectedVersion);
    await this.evidence.record(PLATFORM_TENANT, "mapping_rejected", actorId, mappingId, { previousStatus: mapping.reviewStatus, mappingVersion: next.mappingVersion, reason });
    return next;
  }

  /**
   * 確認の取り消し: a verified mapping goes back to `candidate` and needs a
   * new verification. Items already approved on it are sent back to review
   * when they are applied (the patch engine re-checks the mapping).
   */
  async revoke(mappingId: string, actorId: string, expectedVersion: number, reason: string): Promise<FieldMapping> {
    if (!reason.trim()) throw new RegulatoryValidationError("取り消しの理由を入力してください。");
    const mapping = await this.requireMapping(mappingId, expectedVersion);
    if (mapping.reviewStatus !== "verified") throw new RegulatoryConflictError("mapping_status_changed", "確認済みの対応関係ではありません。");
    const next: FieldMapping = { ...mapping, reviewStatus: "candidate", verifiedBy: null, verifiedAt: null, mappingVersion: mapping.mappingVersion + 1, reviewNote: reason };
    await this.save(next, expectedVersion);
    await this.evidence.record(PLATFORM_TENANT, "mapping_revoked", actorId, mappingId, { previouslyVerifiedBy: mapping.verifiedBy, mappingVersion: next.mappingVersion, reason });
    return next;
  }

  /**
   * The mapping that may drive a patch for (template, field), for a document
   * of `jurisdiction` (null = unknown) at date `at`.
   */
  async resolve(templateId: string, fieldId: string, context: { jurisdiction: Jurisdiction | null; at: string | null; serviceType: string | null }): Promise<MappingResolution> {
    const candidates = (await this.store.listMappings({ documentTemplateId: templateId })).filter(
      (m) =>
        m.fieldId === fieldId &&
        m.reviewStatus !== "rejected" &&
        (m.serviceType === null || m.serviceType === context.serviceType) &&
        (!context.at || ((m.validFrom === null || m.validFrom <= context.at) && (m.validTo === null || context.at <= m.validTo))),
    );
    const local = candidates.filter((m) => m.jurisdiction !== "national");
    if (local.length && context.jurisdiction === null) return { status: "jurisdiction_unknown", localMappings: local };
    const applicable = candidates.filter((m) => m.jurisdiction === "national" || m.jurisdiction === context.jurisdiction);
    // A local rule, when present for the jurisdiction, takes precedence over the national one.
    const ordered = applicable.sort((a, b) => Number(b.jurisdiction !== "national") - Number(a.jurisdiction !== "national") || b.mappingVersion - a.mappingVersion);
    const verified = ordered.find((m) => m.reviewStatus === "verified");
    if (verified) return { status: "verified", mapping: verified };
    const candidate = ordered.find((m) => m.reviewStatus === "candidate");
    if (candidate) return { status: "candidate", mapping: candidate };
    return { status: "none" };
  }
}
