import type { TenantMembershipDirectory } from "../access/types.ts";
import type { PrincipalAuthenticator } from "../identity/types.ts";
import { RegulatoryDiffEngine } from "./diff/diff-engine.ts";
import { EvidenceTrail } from "./evidence/evidence-trail.ts";
import { RegulatoryHttpApi } from "./http/regulatory-http-api.ts";
import { MappingEngine } from "./mapping/mapping-engine.ts";
import { PatchEngine } from "./patch/patch-engine.ts";
import type { BlobStore } from "./registry/blob-store.ts";
import { SourceRegistry } from "./registry/source-registry.ts";
import { RegulatoryService } from "./service/regulatory-service.ts";
import type { RegulatoryStore } from "./store/types.ts";

/**
 * Composition root of the Regulatory Module (one process, no services):
 * Source Registry → Diff Engine → Mapping Engine → Patch Engine → Review /
 * Export service → HTTP API. Shared by the local server, the E2E script and
 * the tests so all of them run the same wiring.
 */
export function createRegulatoryModule(options: { store: RegulatoryStore; blobs: BlobStore; memberships: TenantMembershipDirectory; now?: () => Date }) {
  const { store, blobs, memberships } = options;
  const now = options.now ?? (() => new Date());
  const evidence = new EvidenceTrail(store, now);
  const registry = new SourceRegistry({ store, blobs, evidence });
  const diffEngine = new RegulatoryDiffEngine({ registry, store, evidence });
  const mappings = new MappingEngine({ store, registry, evidence, now });
  const patches = new PatchEngine({ store, blobs, registry, mappings, evidence, now });
  const service = new RegulatoryService({ store, registry, patches, mappings, evidence, memberships, now });
  return {
    store,
    blobs,
    evidence,
    registry,
    diffEngine,
    mappings,
    patches,
    service,
    httpApi(authenticator: PrincipalAuthenticator) {
      return new RegulatoryHttpApi({ authenticator, service });
    },
  };
}

export type RegulatoryModule = ReturnType<typeof createRegulatoryModule>;
