/**
 * REGULATORY PATCH persistence against real PostgreSQL (skipped without DATABASE_URL).
 *
 * HTTP API → RegulatoryService → engines → PostgrestRegulatoryStore + PostgrestBlobStore
 *   → (psql-backed PostgREST stand-in, AS service_role) → db/regulatory_store.sql
 *
 * The real R6 → R8 revision runs end to end on the database, and the
 * invariants the engines rely on are checked in SQL too: privileges and RLS,
 * immutability, compare-and-set, four-eyes on mappings, approval before
 * application, the hash-linked evidence chain and content-addressed blobs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { InMemoryTenantMembershipDirectory } from "../src/access/in-memory-membership-directory.ts";
import type { TenantMembership } from "../src/access/types.ts";
import { AuthenticationError, type PrincipalAuthenticator } from "../src/identity/types.ts";
import { xlsxAdapter } from "../src/regulatory/documents/formats.ts";
import { RegulatoryConflictError, RegulatoryStoreUnavailableError } from "../src/regulatory/errors.ts";
import { PLATFORM_TENANT } from "../src/regulatory/evidence/evidence-trail.ts";
import { SHOGU_R6_TEMPLATE_ID, SHOGU_R8_TEMPLATE } from "../src/regulatory/mapping/profiles/shogu-plan.ts";
import { createRegulatoryModule } from "../src/regulatory/module.ts";
import type { MappingReviewListView, PatchSetView } from "../src/regulatory/service/views.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { PostgrestBlobStore, PostgrestRegulatoryStore } from "../src/regulatory/store/postgrest-regulatory-store.ts";
import { buildFictionalR6Document, installShoguR8UseCase, SHOGU_R8_SERVICE, SHOGU_R8_UPDATE_ID } from "../src/regulatory/usecases/shogu-r8.ts";
import { sha256Hex } from "../src/regulatory/util/text.ts";
import { psqlPostgrest } from "./support/psql-postgrest.ts";

const baseUrl = process.env.DATABASE_URL;
const FIXTURES = fileURLToPath(new URL("./fixtures/regulatory/official", import.meta.url));
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const A = "facility-a";
const B = "facility-b";

/** Own throwaway database: the other real-Postgres files run in parallel on DATABASE_URL. */
const isolatedName = `regulatory_it_${process.pid}`;
const databaseUrl = baseUrl
  ? (() => {
      const url = new URL(baseUrl);
      url.pathname = `/${isolatedName}`;
      return url.toString();
    })()
  : undefined;

function adminSql(query: string): void {
  execFileSync("psql", [baseUrl!, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", query], { stdio: ["ignore", "pipe", "pipe"] });
}

test.before(() => {
  if (!baseUrl) return;
  adminSql(`drop database if exists ${isolatedName}`);
  adminSql(`create database ${isolatedName}`);
});

test.after(() => {
  if (!baseUrl) return;
  adminSql(`drop database if exists ${isolatedName} with (force)`);
});

function psql(args: string[], role?: string): string {
  return execFileSync("psql", [databaseUrl!, "-X", "-qAt", "-v", "ON_ERROR_STOP=1", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(role ? { PGOPTIONS: `-c role=${role}` } : {}) },
  }).trim();
}
const sql = (query: string, role?: string) => psql(["-c", query], role);

/** The statement fails, with an error matching `pattern`. */
function refused(query: string, pattern: RegExp, role?: string): boolean {
  try {
    sql(query, role);
    return false;
  } catch (error) {
    const message = String((error as { stderr?: string }).stderr ?? error);
    if (!pattern.test(message)) throw new Error(`unexpected error: ${message}`);
    return true;
  }
}

const MEMBERS: TenantMembership[] = [
  { tenantId: A, principalId: "p-staff", actorId: "staff-a", roles: ["dispatcher"], active: true },
  { tenantId: A, principalId: "p-manager", actorId: "manager-a", roles: ["supervisor"], active: true },
  { tenantId: B, principalId: "p-manager-b", actorId: "manager-b", roles: ["supervisor"], active: true },
  { tenantId: PLATFORM_TENANT, principalId: "p-reviewer", actorId: "platform:reviewer-1", roles: ["supervisor"], active: true },
];
const authenticator: PrincipalAuthenticator = {
  async authenticate(token) {
    const principalId = token.startsWith("tok-") ? token.slice(4) : "";
    if (!MEMBERS.some((m) => m.principalId === principalId)) throw new AuthenticationError();
    return { principalId, provider: "test" };
  },
};

function moduleOn(url: string) {
  const rest = psqlPostgrest(url);
  const options = { baseUrl: "http://postgrest.test", serviceRoleKey: "test-service-role", fetchImpl: rest.fetch, requestTimeoutMs: 60_000 };
  const store = new PostgrestRegulatoryStore(options);
  const blobs = new PostgrestBlobStore(options);
  const module = createRegulatoryModule({ store, blobs, memberships: new InMemoryTenantMembershipDirectory(MEMBERS) });
  const api = module.httpApi(authenticator);
  const call = async (method: string, path: string, options: { token: string; json?: unknown; bytes?: Uint8Array }) => {
    const headers = new Headers({ authorization: `Bearer tok-${options.token}` });
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.bytes) {
      headers.set("content-type", XLSX);
      body = new Uint8Array(options.bytes).buffer;
    }
    return api.handle(new Request(`http://127.0.0.1${path}`, { method, headers, body }));
  };
  return { module, store, blobs, call, rest };
}

async function ok<T>(response: Response, status = 200): Promise<T> {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text) as T;
}

const USE_CASE_SOURCES = new Set(["mhlw:page:r8-kaitei", "mhlw:page:r6-kaitei", "mhlw:page:shogu-apply", "mhlw:shogu:notice-r8", "mhlw:shogu:plan-r8", "mhlw:shogu:plan-r6"]);

test("REGULATORY PATCH runs on PostgreSQL end to end, with its invariants enforced by the database", { skip: !baseUrl, timeout: 600_000 }, async () => {
  psql(["-f", "tests/postgres/bootstrap.sql"]);
  psql(["-f", "db/regulatory_store.sql"]);
  psql(["-f", "db/regulatory_store.sql"]); // re-runnable

  const { module, store, call, rest } = moduleOn(databaseUrl!);

  // ── 1. official sources: originals stored by the hash the database computes ──
  const fetcher = new PoliteFetcher({ fetchImpl: fixtureFetch(FIXTURES), minIntervalMs: 0, sleep: async () => {} });
  const outcomes = await ingestCatalog({ catalog: SOURCE_CATALOG.filter((s) => USE_CASE_SOURCES.has(s.sourceId)), fetcher, registry: module.registry });
  assert.ok(outcomes.every((o) => o.status !== "failed"), JSON.stringify(outcomes.filter((o) => o.status === "failed")));
  const r8 = await module.registry.latest("mhlw:shogu:plan-r8");
  assert.ok(r8);
  assert.equal(sql(`select encode(sha256(bytes), 'hex') = sha256 from public.regulatory_blobs where sha256 = '${r8.contentHash}'`), "t");
  assert.equal(sha256Hex(await module.registry.readOriginal(r8.revisionId)), r8.contentHash, "read back through PostgREST and verified");
  const again = await ingestCatalog({ catalog: SOURCE_CATALOG.filter((s) => s.sourceId === "mhlw:shogu:plan-r8"), fetcher, registry: module.registry });
  assert.ok(again.every((o) => o.status === "unchanged"), "the same bytes are not a new revision");

  // ── 2. diff, update and candidate mappings; the reviewer verifies over the API ──
  const installed = await installShoguR8UseCase(module, { author: "platform:profile-author", verifier: null });
  const diffCount = Number(sql(`select count(*) from public.regulatory_diffs where to_revision_id = '${installed.revisions.r8}'`));
  assert.ok(diffCount > 200, `${diffCount} diffs stored`);
  const platform = `/api/regulatory/tenants/${PLATFORM_TENANT}`;
  const list = await ok<MappingReviewListView>(await call("GET", `${platform}/mappings`, { token: "p-reviewer" }));
  assert.equal(list.counts.candidate, SHOGU_R8_TEMPLATE.fields.length);
  for (const m of list.mappings) await ok(await call("POST", `${platform}/mappings/${m.mappingId}/verify`, { token: "p-reviewer", json: { expectedVersion: m.mappingVersion } }));
  assert.equal(sql("select count(*) from public.regulatory_mappings where review_status = 'verified' and verified_by = 'platform:reviewer-1' and verified_by <> proposed_by"), String(SHOGU_R8_TEMPLATE.fields.length));

  // ── 3. office: upload fictional data, migrate, enter, approve, apply ──
  const office = `/api/regulatory/tenants/${A}`;
  const sample = buildFictionalR6Document(await module.registry.readOriginal(installed.revisions.r6));
  const { document } = await ok<{ document: { documentId: string } }>(
    await call("POST", `${office}/documents?templateId=${SHOGU_R6_TEMPLATE_ID}&title=${encodeURIComponent("計画書（架空）")}&jurisdiction=local:131016&synthetic=confirmed`, { token: "p-staff", bytes: sample }),
    201,
  );
  let view = await ok<PatchSetView>(await call("POST", `${office}/patch-sets`, { token: "p-staff", json: { updateId: SHOGU_R8_UPDATE_ID, sourceDocumentId: document.documentId, serviceType: SHOGU_R8_SERVICE } }), 201);
  const inputs: Record<string, string | number> = {
    corp_number: "0000000000000",
    confirm_preventive: "✓",
    confirm_short: "✓",
    confirm_sogo: "✓",
    confirm_other: "✓",
    fac_service: "訪問介護",
    fac_total_units: 248000,
    fac_kasan_units: 41250,
  };
  for (const item of view.items.filter((i) => i.patch.status === "REVIEW_REQUIRED")) {
    const value = inputs[item.patch.targetField.fieldId];
    assert.notEqual(value, undefined, `no fictional input for ${item.patch.targetField.fieldId}`);
    await ok(await call("POST", `${office}/patches/${item.patch.patchId}/modify`, { token: "p-staff", json: { value, expectedUpdatedAt: item.patch.updatedAt } }));
  }
  view = await ok<PatchSetView>(await call("GET", `${office}/patch-sets/${view.patchSetId}`, { token: "p-manager" }));
  const first = view.items.find((i) => i.patch.status === "PATCH_PROPOSED")!;
  // Two people approve the same screen at once: the database lets exactly one through.
  const race = await Promise.all([
    call("POST", `${office}/patches/${first.patch.patchId}/approve`, { token: "p-manager", json: { expectedUpdatedAt: first.patch.updatedAt } }),
    call("POST", `${office}/patches/${first.patch.patchId}/approve`, { token: "p-manager", json: { expectedUpdatedAt: first.patch.updatedAt } }),
  ]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  for (const item of view.items.filter((i) => i.patch.status === "PATCH_PROPOSED" && i.patch.patchId !== first.patch.patchId)) {
    await ok(await call("POST", `${office}/patches/${item.patch.patchId}/approve`, { token: "p-manager", json: { expectedUpdatedAt: item.patch.updatedAt } }));
  }
  const applied = await ok<{ version: number; applied: number }>(await call("POST", `${office}/patch-sets/${view.patchSetId}/apply`, { token: "p-manager", json: {} }));
  assert.deepEqual([applied.version, applied.applied], [2, SHOGU_R8_TEMPLATE.fields.length]);
  const replay = await ok<{ version: number | null; applied: number }>(await call("POST", `${office}/patch-sets/${view.patchSetId}/apply`, { token: "p-manager", json: {} }));
  assert.deepEqual([replay.version, replay.applied], [null, 0], "applying twice writes nothing");

  const download = await call("GET", `${office}/documents/${view.targetDocument.documentId}/versions/current/file`, { token: "p-manager" });
  assert.equal(download.status, 200);
  const output = new Uint8Array(await download.arrayBuffer());
  assert.equal(sql(`select content_hash from public.regulatory_document_versions where tenant_id = '${A}' and document_id = '${view.targetDocument.documentId}' and version = 2`), sha256Hex(output));
  const changed = xlsxAdapter.changedLocations(await module.registry.readOriginal(installed.revisions.r8), output);
  assert.deepEqual([changed.formulas.length, changed.styles.length, changed.otherParts.length], [0, 0, 0], "only input cells changed");
  assert.equal(sql(`select count(*) from public.regulatory_patches where tenant_id = '${A}' and status = 'APPLIED' and doc->>'approvedBy' = 'manager-a'`), String(SHOGU_R8_TEMPLATE.fields.length));

  // ── 4. a fresh process sees the same state (nothing lives in memory) ──
  const fresh = moduleOn(databaseUrl!);
  const reread = await ok<PatchSetView>(await fresh.call("GET", `${office}/patch-sets/${view.patchSetId}`, { token: "p-staff" }));
  assert.equal(reread.counts.APPLIED, SHOGU_R8_TEMPLATE.fields.length);
  assert.equal(reread.targetDocument.currentVersion, 2);
  assert.deepEqual(await fresh.module.evidence.verify(A), { ok: true, count: Number(sql(`select count(*) from public.regulatory_evidence where tenant_id = '${A}'`)), brokenAtSeq: null });
  assert.equal((await fresh.module.evidence.verify(PLATFORM_TENANT)).ok, true);

  // ── 5. tenant isolation ──
  assert.equal((await call("GET", `${office}/patch-sets/${view.patchSetId}`, { token: "p-manager-b" })).status, 403);
  assert.equal(await store.getDocument(B, document.documentId), null, "a lookup is scoped by tenant");
  assert.deepEqual(await store.listDocuments(B), []);
  assert.equal(await store.getPatch(B, first.patch.patchId), null);

  // ── 6. compare-and-set at the store ──
  const target = (await store.getDocument(A, view.targetDocument.documentId))!;
  await assert.rejects(store.advanceDocumentVersion(A, target.documentId, 1, 2), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "document_version_stale");
  const patch = (await store.getPatch(A, first.patch.patchId))!;
  await assert.rejects(store.updatePatch({ ...patch, decisionNote: "x" }, { updatedAt: "2000-01-01T00:00:00.000Z", status: patch.status }), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "patch_status_changed");
  const mapping = (await store.listMappings())[0]!;
  await assert.rejects(store.putMapping({ ...mapping, mappingVersion: mapping.mappingVersion + 1 }, mapping.mappingVersion - 1), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "duplicate");
  const last = (await store.lastEvidence(A))!;
  await assert.rejects(store.appendEvidence({ ...last, seq: last.seq + 1, eventId: "ev-x", prevHash: "0".repeat(64), hash: "1".repeat(64) }), (e: unknown) => e instanceof RegulatoryConflictError, "a broken link is refused");
  await assert.rejects(store.appendEvidence({ ...last, eventId: "ev-dup" }), (e: unknown) => e instanceof RegulatoryConflictError, "a sequence number is used once");
  const { created } = await store.insertPatch({ ...patch, status: "DETECTED", decisionNote: "ignored" });
  assert.equal(created, false, "insertPatch is idempotent and never overwrites");
  assert.equal((await store.getPatch(A, patch.patchId))!.status, "APPLIED");

  // ── 7. the database refuses what the engines must never do ──
  // Four-eyes on mappings and an official basis, even through the RPC.
  await assert.rejects(store.putMapping({ ...mapping, verifiedBy: mapping.proposedBy, mappingVersion: mapping.mappingVersion + 1 }, mapping.mappingVersion), RegulatoryStoreUnavailableError);
  await assert.rejects(store.putMapping({ ...mapping, rationale: "書き換え", mappingVersion: mapping.mappingVersion + 1 }, mapping.mappingVersion), RegulatoryStoreUnavailableError, "content is fixed after proposal");
  // No application without an approval on record; applied history stays.
  const proposed = (await store.listPatches(A, view.patchSetId)).find((p) => p.status === "APPLIED")!;
  await assert.rejects(store.updatePatch({ ...proposed, status: "PATCH_PROPOSED", updatedAt: "2099-01-01T00:00:00.000Z" }, { updatedAt: proposed.updatedAt, status: proposed.status }), RegulatoryStoreUnavailableError);
  assert.ok(refused(`update public.regulatory_patches set doc = doc - 'approvedBy' || '{"approvedBy": null}' where tenant_id = '${A}' and patch_id = '${proposed.patchId}'`, /violates check constraint/));
  // Immutable records, even for the table owner.
  assert.ok(refused(`update public.regulatory_document_versions set doc = doc where tenant_id = '${A}'`, /regulatory_immutable/));
  assert.ok(refused(`delete from public.regulatory_evidence where tenant_id = '${A}'`, /regulatory_immutable/));
  assert.ok(refused(`delete from public.regulatory_revisions`, /regulatory_immutable|violates foreign key/));
  assert.ok(refused(`update public.regulatory_revisions set doc = jsonb_set(doc, '{retrievedFrom}', '"https://example.invalid/"')`, /regulatory_revision_immutable/));
  assert.ok(refused(`update public.regulatory_blobs set bytes = bytes`, /regulatory_immutable/));
  assert.ok(refused(`insert into public.regulatory_blobs (sha256, bytes) values ('${"0".repeat(64)}', '\\x00')`, /violates check constraint/));
  assert.ok(refused(`update public.regulatory_documents set current_version = 1, doc = jsonb_set(doc, '{currentVersion}', '1') where tenant_id = '${A}' and document_id = '${target.documentId}'`, /regulatory_document_immutable/));

  // ── 8. privileges: clients have nothing; the service role only reads tables and calls RPCs ──
  for (const role of ["anon", "authenticated"]) {
    assert.ok(refused("select count(*) from public.regulatory_documents", /permission denied/, role));
    assert.ok(refused(`select public.regulatory_list_documents('{"tenantId":"${A}"}')`, /permission denied/, role));
    assert.ok(refused(`select public.regulatory_get_blob('{"hash":"${r8.contentHash}"}')`, /permission denied/, role));
  }
  assert.equal(sql(`select count(*) > 0 from public.regulatory_evidence`, "service_role"), "t");
  assert.ok(refused(`insert into public.regulatory_sources (source_id, doc) values ('x', '{"sourceId":"x"}')`, /permission denied/, "service_role"));
  assert.ok(refused(`update public.regulatory_mappings set review_status = 'verified'`, /permission denied/, "service_role"));
  assert.ok(refused(`delete from public.regulatory_patches`, /permission denied/, "service_role"));
  assert.ok(refused(`truncate public.regulatory_evidence`, /permission denied/, "service_role"));
  assert.equal(sql("select bool_and(relrowsecurity) from pg_class where relname like 'regulatory\\_%' and relkind = 'r'"), "t");
  assert.equal(sql("select count(*) from pg_proc where proname like 'regulatory\\_%' and prosecdef and pg_catalog.has_function_privilege('anon', oid, 'execute')"), "0");

  assert.ok(rest.calls.length > 100, `${rest.calls.length} RPC calls went through PostgREST`);
});
