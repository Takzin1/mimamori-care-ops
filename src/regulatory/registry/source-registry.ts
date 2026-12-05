import { RegulatoryNotFoundError, RegulatoryValidationError } from "../errors.ts";
import { EvidenceTrail, PLATFORM_TENANT } from "../evidence/evidence-trail.ts";
import { isAllowedSourceUrl } from "../security/url-policy.ts";
import type { FetchedResource } from "../sources/fetcher.ts";
import type { RegulatoryStore } from "../store/types.ts";
import {
  LEGAL_FORCE_BY_SOURCE_TYPE,
  type ExtractionStatus,
  type Jurisdiction,
  type RegulatorySource,
  type SourceReference,
  type SourceRevision,
  type SourceType,
} from "../types.ts";
import { sha256Hex } from "../util/text.ts";
import type { BlobStore } from "./blob-store.ts";

export interface SourceDefinition {
  sourceId: string;
  sourceType: SourceType;
  sourceUrl: string;
  documentTitle: string;
  issuingAuthority: string;
  documentNumber?: string | null;
  jurisdiction?: Jurisdiction;
  serviceTypes?: string[];
}

export interface RetrievalMetadata {
  publishedAt?: string | null;
  promulgatedAt?: string | null;
  effectiveAt?: string | null;
  upstreamRevisionId?: string | null;
}

export interface RecordResult {
  revision: SourceRevision;
  /** false when the latest revision of the same line already has this hash. */
  created: boolean;
  superseded: SourceRevision | null;
}

const SUPPORTED_MEDIA: Array<[RegExp, string]> = [
  [/spreadsheetml\.sheet|\.xlsx$/i, "xlsx"],
  [/application\/xml|text\/xml|\.xml$/i, "xml"],
  [/text\/html|\.html?$/i, "html"],
  [/application\/json/i, "json"],
];

/** What the MVP can structure; everything else is stored and shown as unsupported. */
export function extractionStatusFor(mediaType: string, url: string): { status: ExtractionStatus; note: string | null } {
  const probe = `${mediaType} ${url}`;
  if (/vnd\.ms-excel|\.xls$/i.test(probe) && !/sheet/.test(mediaType)) {
    return { status: "unsupported_format", note: "旧形式の Excel（.xls）は MVP の構造化・更新対象外です。原本の保存と差し替え検知のみ行います。" };
  }
  if (/pdf/i.test(probe)) return { status: "unsupported_format", note: "PDF は根拠確認用に原本を保存します（本文の構造化は対象外）。" };
  if (SUPPORTED_MEDIA.some(([re]) => re.test(probe))) return { status: "pending", note: null };
  return { status: "unsupported_format", note: `未対応の形式です（${mediaType}）。` };
}

/**
 * Regulatory Source Registry: logical sources and their immutable retrieved
 * revisions. Originals are written once to the content-addressed blob store;
 * a different hash for the same source (or the same upstream revision) is a
 * new revision that supersedes the previous one, so a silent replacement of a
 * file at the same URL is always detected.
 */
export class SourceRegistry {
  private readonly store: RegulatoryStore;
  private readonly blobs: BlobStore;
  private readonly evidence: EvidenceTrail;
  private readonly systemActor: string;

  constructor(options: { store: RegulatoryStore; blobs: BlobStore; evidence: EvidenceTrail; systemActor?: string }) {
    this.store = options.store;
    this.blobs = options.blobs;
    this.evidence = options.evidence;
    this.systemActor = options.systemActor ?? "system:source-registry";
  }

  async defineSource(definition: SourceDefinition): Promise<RegulatorySource> {
    if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{2,127}$/.test(definition.sourceId)) throw new RegulatoryValidationError("sourceId is not valid");
    if (!isAllowedSourceUrl(definition.sourceUrl)) throw new RegulatoryValidationError("sourceUrl is not an allowed official URL");
    return this.store.putSource({
      sourceId: definition.sourceId,
      sourceType: definition.sourceType,
      legalForce: LEGAL_FORCE_BY_SOURCE_TYPE[definition.sourceType],
      sourceUrl: definition.sourceUrl,
      documentTitle: definition.documentTitle,
      issuingAuthority: definition.issuingAuthority,
      documentNumber: definition.documentNumber ?? null,
      jurisdiction: definition.jurisdiction ?? "national",
      serviceTypes: definition.serviceTypes ?? [],
      createdAt: new Date().toISOString(),
    });
  }

  async record(sourceId: string, fetched: FetchedResource, metadata: RetrievalMetadata = {}): Promise<RecordResult> {
    const source = await this.store.getSource(sourceId);
    if (!source) throw new RegulatoryNotFoundError("source is not defined");
    const contentHash = sha256Hex(fetched.bytes);
    const line = metadata.upstreamRevisionId ?? null;
    const sameLine = (await this.store.listRevisions(sourceId))
      .filter((r) => r.upstreamRevisionId === line)
      .sort((a, b) => a.retrievedAt.localeCompare(b.retrievedAt));
    const latest = sameLine.at(-1) ?? null;
    if (latest && latest.contentHash === contentHash) return { revision: latest, created: false, superseded: null };

    const blob = await this.blobs.put(fetched.bytes);
    const extraction = extractionStatusFor(fetched.mediaType, fetched.url);
    const revision: SourceRevision = {
      revisionId: `${sourceId}@${contentHash.slice(0, 16)}`,
      sourceId,
      supersedesRevisionId: latest?.revisionId ?? null,
      retrievedFrom: fetched.url,
      // 公開日 only when the official material states it; HTTP Last-Modified is kept
      // separately (httpLastModified) and is never presented as a publication date.
      publishedAt: metadata.publishedAt ?? null,
      promulgatedAt: metadata.promulgatedAt ?? null,
      effectiveAt: metadata.effectiveAt ?? null,
      retrievedAt: fetched.retrievedAt,
      contentHash,
      byteLength: fetched.bytes.byteLength,
      mediaType: fetched.mediaType,
      originalFilePath: blob.path,
      httpEtag: fetched.etag,
      httpLastModified: fetched.lastModified,
      upstreamRevisionId: line,
      extractionStatus: extraction.status,
      extractionNote: extraction.note,
      sourceVerificationStatus: isAllowedSourceUrl(fetched.url) ? "official_host_verified" : "unverified",
    };
    const existing = await this.store.getRevision(revision.revisionId);
    if (existing) return { revision: existing, created: false, superseded: null };
    await this.store.insertRevision(revision);
    await this.evidence.record(PLATFORM_TENANT, "source_revision_registered", this.systemActor, revision.revisionId, {
      sourceId,
      url: revision.retrievedFrom,
      contentHash,
      retrievedAt: revision.retrievedAt,
      publishedAt: revision.publishedAt,
      effectiveAt: revision.effectiveAt,
      upstreamRevisionId: line,
    });
    if (latest) {
      await this.evidence.record(PLATFORM_TENANT, "source_revision_superseded", this.systemActor, latest.revisionId, {
        supersededBy: revision.revisionId,
        previousHash: latest.contentHash,
        newHash: contentHash,
      });
    }
    return { revision, created: true, superseded: latest };
  }

  /** Marks extraction outcome on a revision (the only mutable revision fields). */
  async setExtraction(revisionId: string, status: ExtractionStatus, note: string | null) {
    await this.require(revisionId);
    await this.store.setRevisionExtraction(revisionId, status, note);
    return this.require(revisionId);
  }

  async require(revisionId: string): Promise<SourceRevision> {
    const revision = await this.store.getRevision(revisionId);
    if (!revision) throw new RegulatoryNotFoundError("revision not found");
    return revision;
  }

  /** Original bytes, re-verified against the recorded SHA-256. */
  async readOriginal(revisionId: string): Promise<Uint8Array> {
    const revision = await this.require(revisionId);
    const bytes = await this.blobs.get(revision.originalFilePath);
    if (sha256Hex(bytes) !== revision.contentHash) throw new RegulatoryValidationError("original does not match recorded hash");
    return bytes;
  }

  /** Latest revision; `line` undefined = across all upstream revisions (by effective date, then retrieval). */
  async latest(sourceId: string, line?: string | null): Promise<SourceRevision | null> {
    const list = (await this.store.listRevisions(sourceId))
      .filter((r) => line === undefined || r.upstreamRevisionId === line)
      .sort((a, b) => (a.effectiveAt ?? "").localeCompare(b.effectiveAt ?? "") || a.retrievedAt.localeCompare(b.retrievedAt));
    return list.at(-1) ?? null;
  }

  async reference(revisionId: string, locator: string): Promise<SourceReference> {
    const revision = await this.require(revisionId);
    const source = await this.store.getSource(revision.sourceId);
    if (!source) throw new RegulatoryNotFoundError("source not found");
    return {
      sourceId: source.sourceId,
      revisionId,
      url: revision.retrievedFrom,
      contentHash: revision.contentHash,
      locator,
      legalForce: source.legalForce,
      title: source.documentTitle,
    };
  }
}
