import { SourceFetchError, SourcePolicyError } from "../errors.ts";
import type { SourceRegistry } from "../registry/source-registry.ts";
import type { SourceRevision } from "../types.ts";
import type { CatalogSource } from "./catalog.ts";
import { EgovLawApiV2 } from "./egov-adapter.ts";
import type { PoliteFetcher } from "./fetcher.ts";
import { MhlwSourceAdapter, type OfficialLink } from "./mhlw-adapter.ts";

export interface IngestOutcome {
  sourceId: string;
  url: string;
  status: "new_revision" | "unchanged" | "failed";
  revisionId: string | null;
  supersedes: string | null;
  contentHash: string | null;
  /** The file was linked from its official listing page at retrieval time. */
  provenance: "linked_from_official_page" | "not_linked" | "not_checked";
  error: string | null;
}

/**
 * Pulls every catalog source through the adapters into the registry.
 * A failure of one source is reported and does not stop the others.
 */
export async function ingestCatalog(options: {
  catalog: readonly CatalogSource[];
  fetcher: PoliteFetcher;
  registry: SourceRegistry;
  only?: ReadonlySet<string>;
}): Promise<IngestOutcome[]> {
  const mhlw = new MhlwSourceAdapter(options.fetcher);
  const egov = new EgovLawApiV2(options.fetcher);
  const pageLinks = new Map<string, OfficialLink[]>();
  const outcomes: IngestOutcome[] = [];
  const selected = options.catalog.filter((s) => !options.only || options.only.has(s.sourceId));

  const outcomeFrom = (sourceId: string, url: string, result: { revision: SourceRevision; created: boolean; superseded: SourceRevision | null }, provenance: IngestOutcome["provenance"]): IngestOutcome => ({
    sourceId,
    url,
    status: result.created ? "new_revision" : "unchanged",
    revisionId: result.revision.revisionId,
    supersedes: result.superseded?.revisionId ?? null,
    contentHash: result.revision.contentHash,
    provenance,
    error: null,
  });
  const failed = (sourceId: string, url: string, failure: unknown): IngestOutcome => ({
    sourceId,
    url,
    status: "failed",
    revisionId: null,
    supersedes: null,
    contentHash: null,
    provenance: "not_checked",
    error: failure instanceof SourceFetchError || failure instanceof SourcePolicyError ? failure.message : "unexpected error",
  });

  async function links(pageUrl: string): Promise<OfficialLink[] | null> {
    if (pageLinks.has(pageUrl)) return pageLinks.get(pageUrl)!;
    const page = options.catalog.find((s) => s.kind === "mhlw_page" && s.sourceUrl === pageUrl);
    try {
      const { resource, links: found } = await mhlw.listPage(pageUrl);
      if (page) {
        await options.registry.defineSource(page);
        const result = await options.registry.record(page.sourceId, resource);
        outcomes.push(outcomeFrom(page.sourceId, pageUrl, result, "not_checked"));
      }
      pageLinks.set(pageUrl, found);
      return found;
    } catch (failure) {
      if (page) outcomes.push(failed(page.sourceId, pageUrl, failure));
      pageLinks.set(pageUrl, []);
      return null;
    }
  }

  for (const source of selected) {
    try {
      await options.registry.defineSource(source);
    } catch (failure) {
      outcomes.push({ ...failed(source.sourceId, source.sourceUrl, failure), error: failure instanceof Error ? failure.message : "invalid source" });
      continue;
    }
    if (source.kind === "mhlw_page") {
      await links(source.sourceUrl);
      continue;
    }
    if (source.kind === "mhlw_file") {
      for (const retrieval of source.retrievals) {
        const listed = await links(retrieval.linkedFrom);
        const provenance = listed === null ? "not_checked" : listed.some((l) => l.url === retrieval.url) ? "linked_from_official_page" : "not_linked";
        try {
          const resource = await mhlw.fetchDocument(retrieval.url);
          const result = await options.registry.record(source.sourceId, resource, {
            promulgatedAt: source.promulgatedAt ?? null,
            effectiveAt: source.effectiveAt ?? null,
          });
          outcomes.push(outcomeFrom(source.sourceId, retrieval.url, result, provenance));
        } catch (failure) {
          outcomes.push(failed(source.sourceId, retrieval.url, failure));
        }
      }
      continue;
    }
    for (const revisionId of source.revisionIds) {
      try {
        const { resource, data } = await egov.lawData(revisionId);
        const result = await options.registry.record(source.sourceId, resource, {
          upstreamRevisionId: data.revisionInfo.law_revision_id,
          promulgatedAt: data.revisionInfo.amendment_promulgate_date,
          effectiveAt: data.revisionInfo.amendment_enforcement_date,
        });
        outcomes.push(outcomeFrom(source.sourceId, resource.url, result, "not_checked"));
      } catch (failure) {
        outcomes.push(failed(source.sourceId, `law_data/${revisionId}`, failure));
      }
    }
  }
  return outcomes;
}
