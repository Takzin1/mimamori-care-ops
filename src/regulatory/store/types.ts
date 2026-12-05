import type { MeasurementRecord } from "../metrics/measurement.ts";
import type {
  DocumentTemplate,
  DocumentVersion,
  EvidenceEvent,
  FieldMapping,
  ManagedDocument,
  PatchOperation,
  PatchSet,
  RegulatoryDiff,
  RegulatoryRequirement,
  RegulatorySource,
  RegulatoryUpdate,
  SourceRevision,
} from "../types.ts";

/**
 * Persistence for the Regulatory Module.
 *
 * Official data (sources, revisions, diffs, updates, templates, mappings) is
 * national and shared; facility data (documents, patches, evidence,
 * measurements) is always addressed by `tenantId` and never by ID alone.
 * Writes that can race are compare-and-set and fail instead of overwriting.
 */
export interface RegulatoryStore {
  getSource(sourceId: string): Promise<RegulatorySource | null>;
  /** Insert-if-absent; returns the stored record. */
  putSource(source: RegulatorySource): Promise<RegulatorySource>;
  listSources(): Promise<RegulatorySource[]>;

  getRevision(revisionId: string): Promise<SourceRevision | null>;
  /** Immutable: inserting an existing revisionId fails. */
  insertRevision(revision: SourceRevision): Promise<void>;
  /** Extraction status/note are the only mutable fields of a revision. */
  setRevisionExtraction(revisionId: string, status: SourceRevision["extractionStatus"], note: string | null): Promise<void>;
  listRevisions(sourceId: string): Promise<SourceRevision[]>;

  putDiffs(diffs: readonly RegulatoryDiff[]): Promise<void>;
  getDiff(diffId: string): Promise<RegulatoryDiff | null>;
  listDiffs(filter: { fromRevisionId?: string | null; toRevisionId?: string }): Promise<RegulatoryDiff[]>;

  putUpdate(update: RegulatoryUpdate): Promise<void>;
  getUpdate(updateId: string): Promise<RegulatoryUpdate | null>;
  listUpdates(): Promise<RegulatoryUpdate[]>;

  putRequirement(requirement: RegulatoryRequirement): Promise<void>;
  listRequirements(): Promise<RegulatoryRequirement[]>;

  putTemplate(template: DocumentTemplate): Promise<void>;
  getTemplate(templateId: string): Promise<DocumentTemplate | null>;
  listTemplates(): Promise<DocumentTemplate[]>;

  /** Insert when absent, or replace when `expectedVersion` matches the stored mappingVersion. */
  putMapping(mapping: FieldMapping, expectedVersion: number | null): Promise<void>;
  getMapping(mappingId: string): Promise<FieldMapping | null>;
  listMappings(filter?: { documentTemplateId?: string }): Promise<FieldMapping[]>;

  insertDocument(document: ManagedDocument): Promise<void>;
  getDocument(tenantId: string, documentId: string): Promise<ManagedDocument | null>;
  listDocuments(tenantId: string): Promise<ManagedDocument[]>;
  /** CAS on `currentVersion`. */
  advanceDocumentVersion(tenantId: string, documentId: string, expectedVersion: number, nextVersion: number): Promise<void>;

  insertDocumentVersion(version: DocumentVersion): Promise<void>;
  getDocumentVersion(tenantId: string, documentId: string, version: number): Promise<DocumentVersion | null>;
  listDocumentVersions(tenantId: string, documentId: string): Promise<DocumentVersion[]>;

  insertPatchSet(patchSet: PatchSet): Promise<void>;
  getPatchSet(tenantId: string, patchSetId: string): Promise<PatchSet | null>;
  listPatchSets(tenantId: string): Promise<PatchSet[]>;

  /** Idempotent on patchId: an existing patch is returned unchanged. */
  insertPatch(patch: PatchOperation): Promise<{ created: boolean; patch: PatchOperation }>;
  getPatch(tenantId: string, patchId: string): Promise<PatchOperation | null>;
  listPatches(tenantId: string, patchSetId: string): Promise<PatchOperation[]>;
  /** CAS on `updatedAt` + `status`. */
  updatePatch(next: PatchOperation, expected: { updatedAt: string; status: PatchOperation["status"] }): Promise<void>;

  appendEvidence(event: EvidenceEvent): Promise<void>;
  listEvidence(tenantId: string, filter?: { subjectIds?: readonly string[] }): Promise<EvidenceEvent[]>;
  lastEvidence(tenantId: string): Promise<EvidenceEvent | null>;

  appendMeasurement(record: MeasurementRecord): Promise<void>;
  listMeasurements(tenantId: string): Promise<MeasurementRecord[]>;
}
