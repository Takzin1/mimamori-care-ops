import { outboundAbortSignal, outboundTimeoutMs } from "../../outbound.ts";
import { RegulatoryConflictError, RegulatoryNotFoundError, RegulatoryStoreUnavailableError, type RegulatoryConflictReason } from "../errors.ts";
import type { MeasurementRecord } from "../metrics/measurement.ts";
import { blobPathFor, hashFromPath, type BlobStore } from "../registry/blob-store.ts";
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
import { fromBase64, toBase64 } from "../util/base64.ts";
import { sha256Hex } from "../util/text.ts";
import type { RegulatoryStore } from "./types.ts";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface PostgrestRegulatoryOptions {
  baseUrl: string;
  serviceRoleKey: string;
  fetchImpl?: FetchLike;
  requestTimeoutMs?: number;
}

/** Conflicts db/regulatory_store.sql may return; anything else is treated as an unavailable store. */
const CONFLICTS: readonly RegulatoryConflictReason[] = ["duplicate", "document_version_stale", "patch_status_changed"];

/**
 * Single-object RPC client for db/regulatory_store.sql through PostgREST
 * (`POST /rest/v1/rpc/{name}` with `{ p_payload }`). The database performs
 * every compare-and-set and returns `{ conflict }` instead of overwriting.
 * Server-only: it carries the service-role key.
 */
class RegulatoryRpc {
  private readonly baseUrl: string;
  private readonly serviceRoleKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: PostgrestRegulatoryOptions) {
    const base = options.baseUrl.trim();
    if (!base) throw new Error("PostgREST base URL is required");
    if (!options.serviceRoleKey.trim()) throw new Error("service role key is required");
    this.baseUrl = base.endsWith("/") ? base.slice(0, -1) : base;
    this.serviceRoleKey = options.serviceRoleKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = outboundTimeoutMs(options.requestTimeoutMs);
  }

  async call(name: string, payload: unknown): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(`${this.baseUrl}/rest/v1/rpc/${encodeURIComponent(name)}`), {
        method: "POST",
        headers: {
          apikey: this.serviceRoleKey,
          authorization: `Bearer ${this.serviceRoleKey}`,
          accept: "application/json",
          "content-type": "application/json",
          "accept-profile": "public",
          "content-profile": "public",
        },
        body: JSON.stringify({ p_payload: payload }),
        signal: outboundAbortSignal(this.timeoutMs),
      });
    } catch {
      throw new RegulatoryStoreUnavailableError("Regulatory store request failed");
    }
    const raw = await response.text();
    if (!response.ok) throw new RegulatoryStoreUnavailableError(`Regulatory store returned HTTP ${response.status}`);
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      throw new RegulatoryStoreUnavailableError("Regulatory store returned non-JSON response");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new RegulatoryStoreUnavailableError("Regulatory store returned an unexpected shape");
    const result = body as Record<string, unknown>;
    if (typeof result.conflict === "string") {
      if (!(CONFLICTS as readonly string[]).includes(result.conflict)) throw new RegulatoryStoreUnavailableError("Regulatory store returned an unknown conflict");
      throw new RegulatoryConflictError(result.conflict as RegulatoryConflictReason);
    }
    return result;
  }
}

function array<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new RegulatoryStoreUnavailableError("Expected an array");
  return value as T[];
}

function maybe<T>(value: unknown): T | null {
  return value === undefined || value === null ? null : (value as T);
}

/**
 * RegulatoryStore on PostgreSQL (db/regulatory_store.sql). Records are stored
 * as the application's JSON and returned unchanged, so timestamps and IDs
 * compare exactly as the engines wrote them (the patch CAS relies on this).
 */
export class PostgrestRegulatoryStore implements RegulatoryStore {
  private readonly rpc: RegulatoryRpc;

  constructor(options: PostgrestRegulatoryOptions) {
    this.rpc = new RegulatoryRpc(options);
  }

  private async one<T>(name: string, payload: unknown, key: string): Promise<T | null> {
    return maybe<T>((await this.rpc.call(name, payload))[key]);
  }

  private async many<T>(name: string, payload: unknown, key: string): Promise<T[]> {
    return array<T>((await this.rpc.call(name, payload))[key]);
  }

  getSource(sourceId: string) {
    return this.one<RegulatorySource>("regulatory_get_source", { sourceId }, "source");
  }
  async putSource(source: RegulatorySource) {
    const stored = await this.one<RegulatorySource>("regulatory_put_source", { source }, "source");
    if (!stored) throw new RegulatoryStoreUnavailableError("source was not stored");
    return stored;
  }
  listSources() {
    return this.many<RegulatorySource>("regulatory_list_sources", {}, "sources");
  }

  getRevision(revisionId: string) {
    return this.one<SourceRevision>("regulatory_get_revision", { revisionId }, "revision");
  }
  async insertRevision(revision: SourceRevision) {
    await this.rpc.call("regulatory_insert_revision", { revision });
  }
  async setRevisionExtraction(revisionId: string, status: SourceRevision["extractionStatus"], note: string | null) {
    await this.rpc.call("regulatory_set_revision_extraction", { revisionId, status, note });
  }
  listRevisions(sourceId: string) {
    return this.many<SourceRevision>("regulatory_list_revisions", { sourceId }, "revisions");
  }

  async putDiffs(diffs: readonly RegulatoryDiff[]) {
    // Chunked so one request stays well below PostgREST's body limit.
    for (let i = 0; i < diffs.length; i += 200) await this.rpc.call("regulatory_put_diffs", { diffs: diffs.slice(i, i + 200) });
  }
  getDiff(diffId: string) {
    return this.one<RegulatoryDiff>("regulatory_get_diff", { diffId }, "diff");
  }
  listDiffs(filter: { fromRevisionId?: string | null; toRevisionId?: string }) {
    // Absent keys do not filter; a present null matches diffs without an old revision.
    const payload: Record<string, unknown> = {};
    if (filter.fromRevisionId !== undefined) payload.fromRevisionId = filter.fromRevisionId;
    if (filter.toRevisionId !== undefined) payload.toRevisionId = filter.toRevisionId;
    return this.many<RegulatoryDiff>("regulatory_list_diffs", payload, "diffs");
  }

  async putUpdate(update: RegulatoryUpdate) {
    await this.rpc.call("regulatory_put_update", { update });
  }
  getUpdate(updateId: string) {
    return this.one<RegulatoryUpdate>("regulatory_get_update", { updateId }, "update");
  }
  listUpdates() {
    return this.many<RegulatoryUpdate>("regulatory_list_updates", {}, "updates");
  }

  async putRequirement(requirement: RegulatoryRequirement) {
    await this.rpc.call("regulatory_put_requirement", { requirement });
  }
  listRequirements() {
    return this.many<RegulatoryRequirement>("regulatory_list_requirements", {}, "requirements");
  }

  async putTemplate(template: DocumentTemplate) {
    await this.rpc.call("regulatory_put_template", { template });
  }
  getTemplate(templateId: string) {
    return this.one<DocumentTemplate>("regulatory_get_template", { templateId }, "template");
  }
  listTemplates() {
    return this.many<DocumentTemplate>("regulatory_list_templates", {}, "templates");
  }

  async putMapping(mapping: FieldMapping, expectedVersion: number | null) {
    await this.rpc.call("regulatory_put_mapping", { mapping, expectedVersion });
  }
  getMapping(mappingId: string) {
    return this.one<FieldMapping>("regulatory_get_mapping", { mappingId }, "mapping");
  }
  listMappings(filter: { documentTemplateId?: string } = {}) {
    return this.many<FieldMapping>("regulatory_list_mappings", filter.documentTemplateId ? { documentTemplateId: filter.documentTemplateId } : {}, "mappings");
  }

  async insertDocument(document: ManagedDocument) {
    await this.rpc.call("regulatory_insert_document", { document });
  }
  getDocument(tenantId: string, documentId: string) {
    return this.one<ManagedDocument>("regulatory_get_document", { tenantId, documentId }, "document");
  }
  listDocuments(tenantId: string) {
    return this.many<ManagedDocument>("regulatory_list_documents", { tenantId }, "documents");
  }
  async advanceDocumentVersion(tenantId: string, documentId: string, expectedVersion: number, nextVersion: number) {
    await this.rpc.call("regulatory_advance_document_version", { tenantId, documentId, expectedVersion, nextVersion });
  }

  async insertDocumentVersion(version: DocumentVersion) {
    await this.rpc.call("regulatory_insert_document_version", { version });
  }
  getDocumentVersion(tenantId: string, documentId: string, version: number) {
    return this.one<DocumentVersion>("regulatory_get_document_version", { tenantId, documentId, version }, "version");
  }
  listDocumentVersions(tenantId: string, documentId: string) {
    return this.many<DocumentVersion>("regulatory_list_document_versions", { tenantId, documentId }, "versions");
  }

  async insertPatchSet(patchSet: PatchSet) {
    await this.rpc.call("regulatory_insert_patch_set", { patchSet });
  }
  getPatchSet(tenantId: string, patchSetId: string) {
    return this.one<PatchSet>("regulatory_get_patch_set", { tenantId, patchSetId }, "patchSet");
  }
  listPatchSets(tenantId: string) {
    return this.many<PatchSet>("regulatory_list_patch_sets", { tenantId }, "patchSets");
  }

  async insertPatch(patch: PatchOperation) {
    const result = await this.rpc.call("regulatory_insert_patch", { patch });
    const stored = maybe<PatchOperation>(result.patch);
    if (!stored || typeof result.created !== "boolean") throw new RegulatoryStoreUnavailableError("patch was not stored");
    return { created: result.created, patch: stored };
  }
  getPatch(tenantId: string, patchId: string) {
    return this.one<PatchOperation>("regulatory_get_patch", { tenantId, patchId }, "patch");
  }
  listPatches(tenantId: string, patchSetId: string) {
    return this.many<PatchOperation>("regulatory_list_patches", { tenantId, patchSetId }, "patches");
  }
  async updatePatch(next: PatchOperation, expected: { updatedAt: string; status: PatchOperation["status"] }) {
    await this.rpc.call("regulatory_update_patch", { patch: next, expected });
  }

  async appendEvidence(event: EvidenceEvent) {
    await this.rpc.call("regulatory_append_evidence", { event });
  }
  listEvidence(tenantId: string, filter: { subjectIds?: readonly string[] } = {}) {
    return this.many<EvidenceEvent>("regulatory_list_evidence", filter.subjectIds ? { tenantId, subjectIds: filter.subjectIds } : { tenantId }, "events");
  }
  lastEvidence(tenantId: string) {
    return this.one<EvidenceEvent>("regulatory_last_evidence", { tenantId }, "event");
  }

  async appendMeasurement(record: MeasurementRecord) {
    await this.rpc.call("regulatory_append_measurement", { record });
  }
  listMeasurements(tenantId: string) {
    return this.many<MeasurementRecord>("regulatory_list_measurements", { tenantId }, "records");
  }
}

/**
 * Content-addressed blobs in PostgreSQL (`regulatory_blobs`). The database
 * computes the key from the bytes; this adapter re-checks it on write and
 * verifies every read, like the file-system store.
 */
export class PostgrestBlobStore implements BlobStore {
  private readonly rpc: RegulatoryRpc;

  constructor(options: PostgrestRegulatoryOptions) {
    this.rpc = new RegulatoryRpc(options);
  }

  async put(bytes: Uint8Array) {
    const hash = sha256Hex(bytes);
    const result = await this.rpc.call("regulatory_put_blob", { bytesBase64: toBase64(bytes) });
    if (result.hash !== hash) throw new RegulatoryConflictError("document_hash_mismatch", "stored blob does not match its hash");
    return { hash, path: blobPathFor(hash), created: result.created === true };
  }

  async get(path: string) {
    const hash = hashFromPath(path);
    const encoded = (await this.rpc.call("regulatory_get_blob", { hash })).bytesBase64;
    if (typeof encoded !== "string") throw new RegulatoryNotFoundError("blob not found");
    let bytes: Uint8Array;
    try {
      bytes = fromBase64(encoded);
    } catch {
      throw new RegulatoryStoreUnavailableError("Regulatory store returned an invalid blob");
    }
    if (sha256Hex(bytes) !== hash) throw new RegulatoryConflictError("document_hash_mismatch", "stored blob does not match its hash");
    return bytes;
  }

  async has(path: string) {
    return (await this.rpc.call("regulatory_has_blob", { hash: hashFromPath(path) })).exists === true;
  }
}
