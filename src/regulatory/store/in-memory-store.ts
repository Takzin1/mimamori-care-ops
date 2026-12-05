import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { RegulatoryConflictError } from "../errors.ts";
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
import type { RegulatoryStore } from "./types.ts";

const key = (...parts: string[]) => parts.join("\u0000");
const clone = <T>(value: T): T => structuredClone(value);

interface Snapshot {
  sources: RegulatorySource[];
  revisions: SourceRevision[];
  diffs: RegulatoryDiff[];
  updates: RegulatoryUpdate[];
  requirements: RegulatoryRequirement[];
  templates: DocumentTemplate[];
  mappings: FieldMapping[];
  documents: ManagedDocument[];
  versions: DocumentVersion[];
  patchSets: PatchSet[];
  patches: PatchOperation[];
  evidence: EvidenceEvent[];
  measurements: MeasurementRecord[];
}

/** Reference store for tests, the CLI and the local single-user server. */
export class InMemoryRegulatoryStore implements RegulatoryStore {
  protected sources = new Map<string, RegulatorySource>();
  protected revisions = new Map<string, SourceRevision>();
  protected diffs = new Map<string, RegulatoryDiff>();
  protected updates = new Map<string, RegulatoryUpdate>();
  protected requirements = new Map<string, RegulatoryRequirement>();
  protected templates = new Map<string, DocumentTemplate>();
  protected mappings = new Map<string, FieldMapping>();
  protected documents = new Map<string, ManagedDocument>();
  protected versions = new Map<string, DocumentVersion>();
  protected patchSets = new Map<string, PatchSet>();
  protected patches = new Map<string, PatchOperation>();
  protected evidence: EvidenceEvent[] = [];
  protected measurements: MeasurementRecord[] = [];

  protected async changed(): Promise<void> {}

  async getSource(sourceId: string) {
    const s = this.sources.get(sourceId);
    return s ? clone(s) : null;
  }
  async putSource(source: RegulatorySource) {
    const existing = this.sources.get(source.sourceId);
    if (existing) return clone(existing);
    this.sources.set(source.sourceId, clone(source));
    await this.changed();
    return clone(source);
  }
  async listSources() {
    return [...this.sources.values()].map(clone);
  }

  async getRevision(revisionId: string) {
    const r = this.revisions.get(revisionId);
    return r ? clone(r) : null;
  }
  async insertRevision(revision: SourceRevision) {
    if (this.revisions.has(revision.revisionId)) throw new RegulatoryConflictError("duplicate", "revision already registered");
    this.revisions.set(revision.revisionId, clone(revision));
    await this.changed();
  }
  async setRevisionExtraction(revisionId: string, status: SourceRevision["extractionStatus"], note: string | null) {
    const r = this.revisions.get(revisionId);
    if (!r) throw new RegulatoryConflictError("duplicate", "revision not found");
    r.extractionStatus = status;
    r.extractionNote = note;
    await this.changed();
  }
  async listRevisions(sourceId: string) {
    return [...this.revisions.values()].filter((r) => r.sourceId === sourceId).map(clone);
  }

  async putDiffs(diffs: readonly RegulatoryDiff[]) {
    for (const d of diffs) this.diffs.set(d.diffId, clone(d));
    await this.changed();
  }
  async getDiff(diffId: string) {
    const d = this.diffs.get(diffId);
    return d ? clone(d) : null;
  }
  async listDiffs(filter: { fromRevisionId?: string | null; toRevisionId?: string }) {
    return [...this.diffs.values()]
      .filter((d) => (filter.toRevisionId === undefined || d.toRevisionId === filter.toRevisionId) && (filter.fromRevisionId === undefined || d.fromRevisionId === filter.fromRevisionId))
      .map(clone);
  }

  async putUpdate(update: RegulatoryUpdate) {
    this.updates.set(update.updateId, clone(update));
    await this.changed();
  }
  async getUpdate(updateId: string) {
    const u = this.updates.get(updateId);
    return u ? clone(u) : null;
  }
  async listUpdates() {
    return [...this.updates.values()].map(clone);
  }

  async putRequirement(requirement: RegulatoryRequirement) {
    this.requirements.set(requirement.requirementId, clone(requirement));
    await this.changed();
  }
  async listRequirements() {
    return [...this.requirements.values()].map(clone);
  }

  async putTemplate(template: DocumentTemplate) {
    this.templates.set(template.templateId, clone(template));
    await this.changed();
  }
  async getTemplate(templateId: string) {
    const t = this.templates.get(templateId);
    return t ? clone(t) : null;
  }
  async listTemplates() {
    return [...this.templates.values()].map(clone);
  }

  async putMapping(mapping: FieldMapping, expectedVersion: number | null) {
    const existing = this.mappings.get(mapping.mappingId);
    if (expectedVersion === null ? existing !== undefined : existing?.mappingVersion !== expectedVersion) {
      throw new RegulatoryConflictError("duplicate", "mapping version changed");
    }
    this.mappings.set(mapping.mappingId, clone(mapping));
    await this.changed();
  }
  async getMapping(mappingId: string) {
    const m = this.mappings.get(mappingId);
    return m ? clone(m) : null;
  }
  async listMappings(filter: { documentTemplateId?: string } = {}) {
    return [...this.mappings.values()].filter((m) => !filter.documentTemplateId || m.documentTemplateId === filter.documentTemplateId).map(clone);
  }

  async insertDocument(document: ManagedDocument) {
    const k = key(document.tenantId, document.documentId);
    if (this.documents.has(k)) throw new RegulatoryConflictError("duplicate", "document exists");
    this.documents.set(k, clone(document));
    await this.changed();
  }
  async getDocument(tenantId: string, documentId: string) {
    const d = this.documents.get(key(tenantId, documentId));
    return d ? clone(d) : null;
  }
  async listDocuments(tenantId: string) {
    return [...this.documents.values()].filter((d) => d.tenantId === tenantId).map(clone);
  }
  async advanceDocumentVersion(tenantId: string, documentId: string, expectedVersion: number, nextVersion: number) {
    const d = this.documents.get(key(tenantId, documentId));
    if (!d || d.currentVersion !== expectedVersion) throw new RegulatoryConflictError("document_version_stale");
    d.currentVersion = nextVersion;
    await this.changed();
  }

  async insertDocumentVersion(version: DocumentVersion) {
    const k = key(version.tenantId, version.documentId, String(version.version));
    if (this.versions.has(k)) throw new RegulatoryConflictError("document_version_stale", "version exists");
    this.versions.set(k, clone(version));
    await this.changed();
  }
  async getDocumentVersion(tenantId: string, documentId: string, version: number) {
    const v = this.versions.get(key(tenantId, documentId, String(version)));
    return v ? clone(v) : null;
  }
  async listDocumentVersions(tenantId: string, documentId: string) {
    return [...this.versions.values()].filter((v) => v.tenantId === tenantId && v.documentId === documentId).sort((a, b) => a.version - b.version).map(clone);
  }

  async insertPatchSet(patchSet: PatchSet) {
    const k = key(patchSet.tenantId, patchSet.patchSetId);
    if (this.patchSets.has(k)) throw new RegulatoryConflictError("duplicate", "patch set exists");
    this.patchSets.set(k, clone(patchSet));
    await this.changed();
  }
  async getPatchSet(tenantId: string, patchSetId: string) {
    const p = this.patchSets.get(key(tenantId, patchSetId));
    return p ? clone(p) : null;
  }
  async listPatchSets(tenantId: string) {
    return [...this.patchSets.values()].filter((p) => p.tenantId === tenantId).map(clone);
  }

  async insertPatch(patch: PatchOperation) {
    const k = key(patch.tenantId, patch.patchId);
    const existing = this.patches.get(k);
    if (existing) return { created: false, patch: clone(existing) };
    this.patches.set(k, clone(patch));
    await this.changed();
    return { created: true, patch: clone(patch) };
  }
  async getPatch(tenantId: string, patchId: string) {
    const p = this.patches.get(key(tenantId, patchId));
    return p ? clone(p) : null;
  }
  async listPatches(tenantId: string, patchSetId: string) {
    return [...this.patches.values()].filter((p) => p.tenantId === tenantId && p.patchSetId === patchSetId).map(clone);
  }
  async updatePatch(next: PatchOperation, expected: { updatedAt: string; status: PatchOperation["status"] }) {
    const k = key(next.tenantId, next.patchId);
    const current = this.patches.get(k);
    if (!current || current.updatedAt !== expected.updatedAt || current.status !== expected.status) {
      throw new RegulatoryConflictError("patch_status_changed");
    }
    this.patches.set(k, clone(next));
    await this.changed();
  }

  async appendEvidence(event: EvidenceEvent) {
    const last = await this.lastEvidence(event.tenantId);
    if ((last?.seq ?? 0) + 1 !== event.seq || (last?.hash ?? "genesis") !== event.prevHash) {
      throw new RegulatoryConflictError("duplicate", "evidence chain moved");
    }
    this.evidence.push(clone(event));
    await this.changed();
  }
  async listEvidence(tenantId: string, filter: { subjectIds?: readonly string[] } = {}) {
    const subjects = filter.subjectIds ? new Set(filter.subjectIds) : null;
    return this.evidence.filter((e) => e.tenantId === tenantId && (!subjects || subjects.has(e.subjectId))).map(clone);
  }
  async lastEvidence(tenantId: string) {
    for (let i = this.evidence.length - 1; i >= 0; i -= 1) {
      if (this.evidence[i]!.tenantId === tenantId) return clone(this.evidence[i]!);
    }
    return null;
  }

  async appendMeasurement(record: MeasurementRecord) {
    this.measurements.push(clone(record));
    await this.changed();
  }
  async listMeasurements(tenantId: string) {
    return this.measurements.filter((m) => m.tenantId === tenantId).map(clone);
  }

  snapshot(): Snapshot {
    return clone({
      sources: [...this.sources.values()],
      revisions: [...this.revisions.values()],
      diffs: [...this.diffs.values()],
      updates: [...this.updates.values()],
      requirements: [...this.requirements.values()],
      templates: [...this.templates.values()],
      mappings: [...this.mappings.values()],
      documents: [...this.documents.values()],
      versions: [...this.versions.values()],
      patchSets: [...this.patchSets.values()],
      patches: [...this.patches.values()],
      evidence: this.evidence,
      measurements: this.measurements,
    });
  }

  protected restore(s: Snapshot) {
    this.sources = new Map(s.sources.map((x) => [x.sourceId, x]));
    this.revisions = new Map(s.revisions.map((x) => [x.revisionId, x]));
    this.diffs = new Map(s.diffs.map((x) => [x.diffId, x]));
    this.updates = new Map(s.updates.map((x) => [x.updateId, x]));
    this.requirements = new Map(s.requirements.map((x) => [x.requirementId, x]));
    this.templates = new Map(s.templates.map((x) => [x.templateId, x]));
    this.mappings = new Map(s.mappings.map((x) => [x.mappingId, x]));
    this.documents = new Map(s.documents.map((x) => [key(x.tenantId, x.documentId), x]));
    this.versions = new Map(s.versions.map((x) => [key(x.tenantId, x.documentId, String(x.version)), x]));
    this.patchSets = new Map(s.patchSets.map((x) => [key(x.tenantId, x.patchSetId), x]));
    this.patches = new Map(s.patches.map((x) => [key(x.tenantId, x.patchId), x]));
    this.evidence = s.evidence;
    this.measurements = s.measurements;
  }
}

/**
 * Local single-process persistence: the in-memory store, written atomically to
 * a JSON file after every mutation. For the local demo only — production uses
 * db/regulatory_store.sql.
 */
export class JsonFileRegulatoryStore extends InMemoryRegulatoryStore {
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  private constructor(file: string) {
    super();
    this.file = file;
  }

  static async open(file: string): Promise<JsonFileRegulatoryStore> {
    const store = new JsonFileRegulatoryStore(file);
    try {
      store.restore(JSON.parse(await readFile(file, "utf8")) as Snapshot);
    } catch (failure) {
      if ((failure as { code?: string }).code !== "ENOENT") throw failure;
    }
    return store;
  }

  protected override async changed() {
    const data = JSON.stringify(this.snapshot());
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    await this.writing;
  }
}
