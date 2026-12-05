import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { InMemoryTenantMembershipDirectory } from "../src/access/in-memory-membership-directory.ts";
import type { TenantMembership } from "../src/access/types.ts";
import { AuthenticationError, type PrincipalAuthenticator } from "../src/identity/types.ts";
import { PLATFORM_TENANT } from "../src/regulatory/evidence/evidence-trail.ts";
import { SHOGU_R6_TEMPLATE_ID, SHOGU_R8_TEMPLATE } from "../src/regulatory/mapping/profiles/shogu-plan.ts";
import { createRegulatoryModule } from "../src/regulatory/module.ts";
import { InMemoryBlobStore } from "../src/regulatory/registry/blob-store.ts";
import type { MappingReviewListView, MeView, PatchSetView } from "../src/regulatory/service/views.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { InMemoryRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import { buildFictionalR6Document, installShoguR8UseCase, SHOGU_R8_SERVICE, SHOGU_R8_UPDATE_ID } from "../src/regulatory/usecases/shogu-r8.ts";

/**
 * V4: a real 監修者 verifies the national field mappings on the platform side
 * (tenant `_platform`) instead of a fictional verifier wired in code.
 */
const FIXTURES = fileURLToPath(new URL("./fixtures/regulatory/official", import.meta.url));
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const A = "tenant-a";
const AUTHOR = "platform:profile-author";

const MEMBERS: TenantMembership[] = [
  { tenantId: A, principalId: "p-staff", actorId: "staff-a", roles: ["dispatcher"], active: true },
  { tenantId: A, principalId: "p-manager", actorId: "manager-a", roles: ["supervisor"], active: true },
  { tenantId: PLATFORM_TENANT, principalId: "p-reviewer", actorId: "platform:reviewer-1", roles: ["supervisor"], active: true },
  { tenantId: PLATFORM_TENANT, principalId: "p-reviewer-2", actorId: "platform:reviewer-2", roles: ["supervisor"], active: true },
  { tenantId: PLATFORM_TENANT, principalId: "p-platform-auditor", actorId: "platform:auditor", roles: ["auditor"], active: true },
  // The profile author is also a platform member: they may see and reject, never verify their own proposals.
  { tenantId: PLATFORM_TENANT, principalId: "p-author", actorId: AUTHOR, roles: ["supervisor"], active: true },
  { tenantId: PLATFORM_TENANT, principalId: "p-former", actorId: "platform:former", roles: ["supervisor"], active: false },
];
const TOKENS = new Map(MEMBERS.map((m) => [`tok-${m.principalId.slice(2)}`, m.principalId]));
const authenticator: PrincipalAuthenticator = {
  async authenticate(token) {
    const principalId = TOKENS.get(token);
    if (!principalId) throw new AuthenticationError();
    return { principalId, provider: "test" };
  },
};

async function setup() {
  const store = new InMemoryRegulatoryStore();
  let clock = Date.parse("2026-12-05T00:00:00.000Z");
  const module = createRegulatoryModule({ store, blobs: new InMemoryBlobStore(), memberships: new InMemoryTenantMembershipDirectory(MEMBERS), now: () => new Date((clock += 1000)) });
  const fetcher = new PoliteFetcher({ fetchImpl: fixtureFetch(FIXTURES), minIntervalMs: 0, sleep: async () => {} });
  await ingestCatalog({ catalog: SOURCE_CATALOG, fetcher, registry: module.registry });
  // No verifier: every mapping stays a candidate until a person verifies it.
  const installed = await installShoguR8UseCase(module, { author: AUTHOR, verifier: null });
  const api = module.httpApi(authenticator);
  const call = async (method: string, path: string, options: { token?: string | null; json?: unknown; bytes?: Uint8Array } = {}) => {
    const headers = new Headers();
    if (options.token !== null) headers.set("authorization", `Bearer ${options.token ?? "tok-reviewer"}`);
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
  return { module, store, call, installed };
}

const platform = `/api/regulatory/tenants/${PLATFORM_TENANT}`;
const office = `/api/regulatory/tenants/${A}`;

async function body<T>(res: Response, status = 200): Promise<T> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text) as T;
}

test("platform reviewer: candidates drive no patch until a different person verifies them over the API", async () => {
  const { module, call, installed } = await setup();

  // Office side: with only candidate mappings, every item waits and nothing can be approved.
  const sample = buildFictionalR6Document(await module.registry.readOriginal(installed.revisions.r6));
  const uploaded = await body<{ document: { documentId: string } }>(
    await call("POST", `${office}/documents?templateId=${SHOGU_R6_TEMPLATE_ID}&title=${encodeURIComponent("計画書（架空）")}&jurisdiction=local:131016&synthetic=confirmed`, { token: "tok-staff", bytes: sample }),
    201,
  );
  const startInput = { updateId: SHOGU_R8_UPDATE_ID, sourceDocumentId: uploaded.document.documentId, serviceType: SHOGU_R8_SERVICE };
  let set = await body<PatchSetView>(await call("POST", `${office}/patch-sets`, { token: "tok-staff", json: startInput }), 201);
  assert.equal(set.counts.MAPPED, SHOGU_R8_TEMPLATE.fields.length, "every field waits on its mapping");
  assert.ok(set.items.every((i) => i.patch.afterValue === null && i.allowedActions.every((a) => a !== "approve" && a !== "modify")));
  const waiting = set.items.find((i) => i.patch.targetField.fieldId === "fac_name")!;
  assert.equal((await call("POST", `${office}/patches/${waiting.patch.patchId}/approve`, { token: "tok-manager", json: { expectedUpdatedAt: waiting.patch.updatedAt } })).status, 409);

  // Platform side: the reviewer sees each mapping with its official basis.
  const me = await body<MeView>(await call("GET", `${platform}/me`));
  assert.deepEqual([me.scope, me.actorId, me.can.reviewMappings, me.can.decide], ["platform", "platform:reviewer-1", true, false]);
  let list = await body<MappingReviewListView>(await call("GET", `${platform}/mappings`));
  assert.equal(list.counts.candidate, SHOGU_R8_TEMPLATE.fields.length);
  assert.equal(list.counts.verified, 0);
  const corpNumber = list.mappings.find((m) => m.target.fieldId === "corp_number")!;
  assert.equal(corpNumber.from, null, "a new field has no old-form counterpart");
  assert.equal(corpNumber.policyLabel, "新しく入力が必要");
  assert.ok(corpNumber.target.officialLabels.some((l) => l.text === "法人番号"), "the label pinned in the official form");
  assert.match(corpNumber.source!.href, /001675724\.pdf#page=22$/, "a link to the page of the notice");
  assert.ok(corpNumber.diff && corpNumber.diff.kind === "ADD", "the official form change at the field");
  const facName = list.mappings.find((m) => m.target.fieldId === "fac_name")!;
  assert.equal(facName.from?.fieldId, "fac_name");
  assert.equal(facName.from?.templateId, SHOGU_R6_TEMPLATE_ID);
  assert.deepEqual(facName.allowedActions, ["verify", "reject"]);
  assert.ok(list.mappings.every((m) => m.source && m.requirement), "every proposal names its basis");

  // Read-only platform member, office members, retired members and strangers cannot decide.
  const auditorView = await body<MappingReviewListView>(await call("GET", `${platform}/mappings`, { token: "tok-platform-auditor" }));
  assert.ok(auditorView.mappings.every((m) => m.allowedActions.length === 0));
  const verifyBody = { expectedVersion: facName.mappingVersion };
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { token: "tok-platform-auditor", json: verifyBody })).status, 403);
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { token: "tok-manager", json: verifyBody })).status, 403, "an office supervisor is not a platform reviewer");
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { token: "tok-former", json: verifyBody })).status, 403);
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { token: null, json: verifyBody })).status, 401);
  assert.equal((await call("GET", `${office}/mappings`, { token: "tok-manager" })).status, 404, "offices have no mapping routes");
  assert.equal((await call("POST", `${office}/mappings/${facName.mappingId}/verify`, { token: "tok-manager", json: verifyBody })).status, 404);
  // The platform tenant holds no office documents.
  assert.equal((await call("GET", `${platform}/documents`)).status, 403);
  assert.equal((await call("GET", `${platform}/updates`)).status, 403);
  assert.equal((await call("GET", `${office}/updates`)).status, 403, "a platform reviewer is not an office member");

  // Four-eyes: the author cannot verify their own proposal, through the API either.
  const authorView = (await body<MappingReviewListView>(await call("GET", `${platform}/mappings`, { token: "tok-author" }))).mappings.find((m) => m.mappingId === facName.mappingId)!;
  assert.deepEqual(authorView.allowedActions, ["reject"]);
  assert.match(authorView.blockedReason!, /提案者本人/);
  const self = await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { token: "tok-author", json: verifyBody });
  assert.equal(self.status, 409);
  assert.equal(((await self.json()) as { error: { details: { reason: string } } }).error.details.reason, "self_verification");

  // Bad input and stale screens.
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { json: {} })).status, 400);
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { json: { expectedVersion: "1" } })).status, 400);
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/reject`, { json: { expectedVersion: facName.mappingVersion, reason: "  " } })).status, 400);
  const stale = await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { json: { expectedVersion: facName.mappingVersion + 1 } });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { error: { details: { reason: string } } }).error.details.reason, "mapping_status_changed");
  assert.equal((await call("POST", `${platform}/mappings/map:nope/verify`, { json: verifyBody })).status, 404);
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/approve`, { json: verifyBody })).status, 404, "only verify / reject / revoke");

  // The reviewer verifies every proposal (the actor comes from the platform membership, never the body).
  for (const m of list.mappings) {
    const res = await call("POST", `${platform}/mappings/${m.mappingId}/verify`, { json: { expectedVersion: m.mappingVersion, note: "公式様式の該当欄と通知を確認", actorId: "someone-else" } });
    const verified = (await body<{ mapping: { verifiedBy: string; reviewStatus: string; mappingVersion: number } }>(res)).mapping;
    assert.deepEqual([verified.reviewStatus, verified.verifiedBy, verified.mappingVersion], ["verified", "platform:reviewer-1", m.mappingVersion + 1]);
  }
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/verify`, { token: "tok-reviewer-2", json: { expectedVersion: facName.mappingVersion + 1 } })).status, 409, "already verified");
  list = await body<MappingReviewListView>(await call("GET", `${platform}/mappings`));
  assert.deepEqual(list.counts, { candidate: 0, verified: SHOGU_R8_TEMPLATE.fields.length, rejected: 0 });
  assert.equal(list.mappings.find((m) => m.mappingId === facName.mappingId)!.reviewNote, "公式様式の該当欄と通知を確認");

  // Office side: re-proposing picks up the verifications; carried values can now be approved.
  set = await body<PatchSetView>(await call("POST", `${office}/patch-sets`, { token: "tok-staff", json: startInput }), 201);
  assert.equal(set.counts.MAPPED + set.counts.DETECTED, 0);
  assert.equal(set.counts.PATCH_PROPOSED + set.counts.REVIEW_REQUIRED, SHOGU_R8_TEMPLATE.fields.length);
  const facItem = set.items.find((i) => i.patch.targetField.fieldId === "fac_name")!;
  assert.equal(facItem.mapping?.verifiedBy, "platform:reviewer-1");
  await body(await call("POST", `${office}/patches/${facItem.patch.patchId}/approve`, { token: "tok-manager", json: { expectedUpdatedAt: facItem.patch.updatedAt } }));

  // A second reviewer revokes the verification: the approved item is not written and goes back to review.
  const facNow = list.mappings.find((m) => m.mappingId === facName.mappingId)!;
  assert.deepEqual(facNow.allowedActions, ["revoke", "reject"]);
  assert.equal((await call("POST", `${platform}/mappings/${facName.mappingId}/revoke`, { token: "tok-reviewer-2", json: { expectedVersion: facNow.mappingVersion } })).status, 400, "a reason is required");
  const revoked = (await body<{ mapping: { reviewStatus: string; verifiedBy: string | null; reviewNote: string } }>(
    await call("POST", `${platform}/mappings/${facName.mappingId}/revoke`, { token: "tok-reviewer-2", json: { expectedVersion: facNow.mappingVersion, reason: "事業所名の欄の位置を再確認する" } }),
  )).mapping;
  assert.deepEqual([revoked.reviewStatus, revoked.verifiedBy, revoked.reviewNote], ["candidate", null, "事業所名の欄の位置を再確認する"]);
  const applied = await body<{ version: number | null; skipped: Array<{ patchId: string; reason: string }> }>(await call("POST", `${office}/patch-sets/${set.patchSetId}/apply`, { token: "tok-manager", json: {} }));
  assert.equal(applied.version, null, "nothing else was approved, so no new version");
  assert.deepEqual(applied.skipped, [{ patchId: facItem.patch.patchId, reason: "reopened" }]);
  set = await body<PatchSetView>(await call("GET", `${office}/patch-sets/${set.patchSetId}`, { token: "tok-staff" }));
  assert.equal(set.items.find((i) => i.patch.patchId === facItem.patch.patchId)!.patch.status, "REVIEW_REQUIRED");

  // Rejecting: the mapping never drives a patch again; a rejected one cannot be verified.
  const phone = list.mappings.find((m) => m.target.fieldId === "phone")!;
  await body(await call("POST", `${platform}/mappings/${phone.mappingId}/reject`, { token: "tok-reviewer-2", json: { expectedVersion: phone.mappingVersion, reason: "確認のため一度却下" } }));
  assert.equal((await call("POST", `${platform}/mappings/${phone.mappingId}/verify`, { json: { expectedVersion: phone.mappingVersion + 1 } })).status, 409);
  assert.equal((await module.mappings.resolve(SHOGU_R8_TEMPLATE.templateId, "phone", { jurisdiction: "local:131016", at: "2026-04-01", serviceType: SHOGU_R8_SERVICE })).status, "none");

  // Every decision is on the platform evidence chain, attributed to the platform member.
  const events = await module.store.listEvidence(PLATFORM_TENANT);
  const verifiedEvents = events.filter((e) => e.type === "mapping_verified");
  assert.equal(verifiedEvents.length, SHOGU_R8_TEMPLATE.fields.length);
  assert.ok(verifiedEvents.every((e) => e.actorId === "platform:reviewer-1" && e.data.note === "公式様式の該当欄と通知を確認"));
  const revokedEvent = events.find((e) => e.type === "mapping_revoked")!;
  assert.deepEqual([revokedEvent.actorId, revokedEvent.data.previouslyVerifiedBy, revokedEvent.data.reason], ["platform:reviewer-2", "platform:reviewer-1", "事業所名の欄の位置を再確認する"]);
  assert.equal(events.filter((e) => e.type === "mapping_rejected").length, 1);
  assert.deepEqual(await module.evidence.verify(PLATFORM_TENANT), { ok: true, count: events.length, brokenAtSeq: null });
  assert.equal((await module.store.listEvidence(A)).filter((e) => e.type.startsWith("mapping_")).length, 0, "mapping decisions are not office events");
});
