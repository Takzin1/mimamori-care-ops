import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { InMemoryTenantMembershipDirectory } from "../src/access/in-memory-membership-directory.ts";
import type { TenantMembership } from "../src/access/types.ts";
import { AuthenticationError, type PrincipalAuthenticator } from "../src/identity/types.ts";
import { xlsxAdapter } from "../src/regulatory/documents/formats.ts";
import { SHOGU_R6_TEMPLATE_ID, SHOGU_R8_TEMPLATE } from "../src/regulatory/mapping/profiles/shogu-plan.ts";
import { createRegulatoryModule } from "../src/regulatory/module.ts";
import { InMemoryBlobStore } from "../src/regulatory/registry/blob-store.ts";
import type { PatchSetView, UpdateSummaryView } from "../src/regulatory/service/views.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { InMemoryRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import { buildFictionalR6Document, FICTIONAL_R6_VALUES, installShoguR8UseCase, SHOGU_R8_SERVICE, SHOGU_R8_UPDATE_ID } from "../src/regulatory/usecases/shogu-r8.ts";
import { sha256Hex } from "../src/regulatory/util/text.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/regulatory/official", import.meta.url));
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const A = "tenant-a";
const B = "tenant-b";

const MEMBERS: TenantMembership[] = [
  { tenantId: A, principalId: "p-staff", actorId: "staff-a", roles: ["dispatcher"], active: true },
  { tenantId: A, principalId: "p-manager", actorId: "manager-a", roles: ["supervisor"], active: true },
  { tenantId: A, principalId: "p-auditor", actorId: "auditor-a", roles: ["auditor"], active: true },
  { tenantId: A, principalId: "p-retired", actorId: "retired-a", roles: ["supervisor"], active: false },
  { tenantId: B, principalId: "p-manager-b", actorId: "manager-b", roles: ["supervisor"], active: true },
];
const TOKENS = new Map([
  ["tok-staff", "p-staff"],
  ["tok-manager", "p-manager"],
  ["tok-auditor", "p-auditor"],
  ["tok-retired", "p-retired"],
  ["tok-manager-b", "p-manager-b"],
]);
const authenticator: PrincipalAuthenticator = {
  async authenticate(token) {
    const principalId = TOKENS.get(token);
    if (!principalId) throw new AuthenticationError();
    return { principalId, provider: "test" };
  },
};

async function setup() {
  const store = new InMemoryRegulatoryStore();
  const blobs = new InMemoryBlobStore();
  let clock = Date.parse("2026-12-05T00:00:00.000Z");
  const module = createRegulatoryModule({ store, blobs, memberships: new InMemoryTenantMembershipDirectory(MEMBERS), now: () => new Date((clock += 1000)) });
  const fetcher = new PoliteFetcher({ fetchImpl: fixtureFetch(FIXTURES), minIntervalMs: 0, sleep: async () => {} });
  await ingestCatalog({ catalog: SOURCE_CATALOG, fetcher, registry: module.registry });
  const installed = await installShoguR8UseCase(module, { author: "platform:profile-author", verifier: "platform:supervisor" });
  const api = module.httpApi(authenticator);
  const call = async (method: string, path: string, options: { token?: string | null; json?: unknown; bytes?: Uint8Array; type?: string; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(options.headers ?? {});
    if (options.token !== null) headers.set("authorization", `Bearer ${options.token ?? "tok-manager"}`);
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.bytes) {
      headers.set("content-type", options.type ?? XLSX);
      body = new Uint8Array(options.bytes).buffer;
    }
    return api.handle(new Request(`http://127.0.0.1${path}`, { method, headers, body }));
  };
  const r6 = await module.registry.readOriginal(installed.revisions.r6);
  const r8 = await module.registry.readOriginal(installed.revisions.r8);
  return { module, call, installed, r6, r8 };
}

const base = (tenant = A) => `/api/regulatory/tenants/${tenant}`;
const uploadPath = (tenant = A, extra = "") =>
  `${base(tenant)}/documents?templateId=${SHOGU_R6_TEMPLATE_ID}&title=${encodeURIComponent("処遇改善計画書（令和６年度・架空）")}&jurisdiction=local:131016${extra}`;

async function upload(call: Awaited<ReturnType<typeof setup>>["call"], bytes: Uint8Array, token = "tok-staff") {
  const res = await call("POST", uploadPath(A, "&synthetic=confirmed"), { token, bytes });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { document: { documentId: string } }).document.documentId;
}

test("end to end over HTTP: upload → changes only → approve → apply → export xlsx, history and evidence", async () => {
  const { call, r6, r8, installed } = await setup();
  const values = { ...FICTIONAL_R6_VALUES, corp_addr2: "=1+1（架空）" };
  const documentId = await upload(call, buildFictionalR6Document(r6, values));

  // Screen 1: the update, its dates and basis, the document needing action.
  const updates = ((await (await call("GET", `${base()}/updates`, { token: "tok-auditor" })).json()) as { updates: UpdateSummaryView[] }).updates;
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.effectiveAt, "2026-04-01");
  assert.match(updates[0]!.publishedAtBasis!, /通知の発出日/);
  assert.deepEqual(updates[0]!.documents.map((d) => d.state), ["not_started"]);
  assert.ok(updates[0]!.sources.some((s) => s.role === "related" && s.legalForce === "administrative_guidance"));

  // Screen 2: start the migration (preparer), see only the changes.
  const started = await call("POST", `${base()}/patch-sets`, { token: "tok-staff", json: { updateId: SHOGU_R8_UPDATE_ID, sourceDocumentId: documentId, serviceType: SHOGU_R8_SERVICE } });
  assert.equal(started.status, 201);
  let view = (await started.json()) as PatchSetView;
  assert.equal(view.items.length, SHOGU_R8_TEMPLATE.fields.length);
  assert.ok(view.formChanges.related.some((d) => d.label.endsWith("表１　交付率一覧：訪問介護")), "the 訪問介護 rate change is shown");
  assert.ok(view.formChanges.related.length < 60, `only related changes (${view.formChanges.related.length})`);
  assert.ok(view.formChanges.otherServiceCount > 0, "changes for other services are not listed");
  const corpNumber = view.items.find((i) => i.patch.targetField.fieldId === "corp_number")!;
  assert.match(corpNumber.source!.href, /001675724\.pdf#page=22$/);
  assert.deepEqual(corpNumber.allowedActions.sort(), ["hold", "modify"], "the preparer's view offers no decisions");

  // The preparer enters the new value; the supervisor approves; staff cannot approve.
  const modify = await call("POST", `${base()}/patches/${corpNumber.patch.patchId}/modify`, { token: "tok-staff", json: { value: "0000000000000", expectedUpdatedAt: corpNumber.patch.updatedAt } });
  assert.equal(modify.status, 200);
  const modified = ((await modify.json()) as { patch: { updatedAt: string } }).patch;
  assert.equal((await call("POST", `${base()}/patches/${corpNumber.patch.patchId}/approve`, { token: "tok-staff", json: { expectedUpdatedAt: modified.updatedAt } })).status, 403);
  assert.equal((await call("POST", `${base()}/patches/${corpNumber.patch.patchId}/approve`, { json: { expectedUpdatedAt: modified.updatedAt } })).status, 200);
  for (const item of view.items.filter((i) => i.patch.status === "PATCH_PROPOSED")) {
    const res = await call("POST", `${base()}/patches/${item.patch.patchId}/approve`, { json: { expectedUpdatedAt: item.patch.updatedAt } });
    assert.equal(res.status, 200);
  }
  // A stale screen gets a conflict, not a silent overwrite.
  const stale = await call("POST", `${base()}/patches/${corpNumber.patch.patchId}/reject`, { json: { reason: "x", expectedUpdatedAt: corpNumber.patch.updatedAt } });
  assert.equal(stale.status, 409);

  // Screen 3: apply (supervisor only), then export.
  assert.equal((await call("POST", `${base()}/patch-sets/${view.patchSetId}/apply`, { token: "tok-staff", json: {} })).status, 403);
  const applied = (await (await call("POST", `${base()}/patch-sets/${view.patchSetId}/apply`, { json: {} })).json()) as { version: number; applied: number };
  assert.deepEqual(applied, { version: 2, applied: 19, skipped: [] });
  view = (await (await call("GET", `${base()}/patch-sets/${view.patchSetId}`, { token: "tok-auditor" })).json()) as PatchSetView;
  assert.equal(view.counts.APPLIED, 19);
  assert.deepEqual(view.items.find((i) => i.patch.status === "APPLIED")!.allowedActions, [], "auditors see, never change");

  const xlsx = await call("GET", `${base()}/documents/${view.targetDocument.documentId}/versions/current/file`, { token: "tok-auditor" });
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.headers.get("content-type"), XLSX);
  assert.match(xlsx.headers.get("content-disposition")!, /^attachment; filename="shogu-plan-r8_doc-[0-9a-f]+_v2\.xlsx"$/);
  assert.equal(xlsx.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  const out = new Uint8Array(await xlsx.arrayBuffer());
  const changed = xlsxAdapter.changedLocations(r8, out);
  assert.deepEqual([changed.formulas, changed.styles, changed.otherParts], [[], [], []]);
  const doc = xlsxAdapter.open(out);
  assert.equal(doc.read(SHOGU_R8_TEMPLATE.fields.find((f) => f.fieldId === "corp_number")!), "0000000000000");
  assert.equal(doc.isFormula("基本情報入力シート!L19"), false, "formula-like text stays text");

  const original = await call("GET", `${base()}/documents/${view.targetDocument.documentId}/versions/1/file`);
  assert.equal(sha256Hex(new Uint8Array(await original.arrayBuffer())), sha256Hex(r8), "the pre-update document (official blank form) is retrievable");
  const official = await call("GET", `${base()}/sources/${encodeURIComponent(installed.revisions.notice)}/original`);
  assert.equal(official.status, 200);
  assert.equal(official.headers.get("content-type"), "application/pdf");

  const csvBytes = new Uint8Array(await (await call("GET", `${base()}/patch-sets/${view.patchSetId}/exports/history.csv`)).arrayBuffer());
  assert.deepEqual([...csvBytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM for Excel");
  const csv = new TextDecoder().decode(csvBytes);
  assert.ok(csv.startsWith("番号,項目,セル・位置,状態"));
  assert.ok(csv.includes("'=1+1（架空）"), "formula injection neutralized in CSV");
  assert.ok(!/,=1\+1/.test(csv));
  const evidence = (await (await call("GET", `${base()}/patch-sets/${view.patchSetId}/exports/evidence.json`, { token: "tok-auditor" })).json()) as {
    chainVerification: { tenant: { ok: boolean }; platform: { ok: boolean } };
    events: { tenant: Array<{ type: string }>; platform: Array<{ type: string }> };
    disclaimer: string;
  };
  assert.equal(evidence.chainVerification.tenant.ok, true);
  assert.equal(evidence.chainVerification.platform.ok, true);
  assert.equal(evidence.events.tenant.filter((e) => e.type === "patch_applied").length, 19);
  assert.ok(evidence.events.platform.some((e) => e.type === "mapping_verified"));
  assert.match(evidence.disclaimer, /保証するものではありません/);

  const report = (await (await call("GET", `${base()}/measurements/report`, { token: "tok-auditor" })).json()) as {
    report: { targets: Array<{ label: string; status: string; actual: string }> };
    expectedChanges: Array<{ id: string; detected: boolean }>;
  };
  const target = (label: string) => report.report.targets.find((t) => t.label.includes(label))!;
  assert.equal(target("意図しない変更").actual, "0件");
  assert.equal(target("未承認変更").actual, "0件");
  assert.equal(target("根拠資料付与率").actual, "19/19");
  assert.equal(target("総作業時間").status, "not_measured", "time reduction is never shown before it is measured");
  assert.deepEqual(report.expectedChanges.filter((e) => !e.detected), []);

  // Measurement: one side alone is not a result; observations are counted, never inferred.
  const timing = await call("POST", `${base()}/measurements/timings`, { json: { task: "total", mode: "baseline", durationMs: 5_400_000, counters: { sendBacks: 2 } } });
  assert.equal(timing.status, 201);
  const observation = { hypothesisId: "H5", verdict: "supports", source: "interview", note: "架空の検証：根拠資料へのリンクがあると確認が速いとの声" };
  assert.equal((await call("POST", `${base()}/measurements/observations`, { json: observation })).status, 201);
  assert.equal((await call("POST", `${base()}/measurements/observations`, { token: "tok-auditor", json: observation })).status, 403);
  assert.equal((await call("POST", `${base()}/measurements/observations`, { json: { ...observation, hypothesisId: "H9" } })).status, 400);
  assert.equal((await call("POST", `${base()}/measurements/observations`, { json: { ...observation, note: "" } })).status, 400, "an observation needs its evidence");
  const measured = (await (await call("GET", `${base()}/measurements/report`, { token: "tok-auditor" })).json()) as {
    report: { targets: Array<{ label: string; status: string }>; hypotheses: Array<{ id: string; supports: number; refutes: number }> };
  };
  assert.equal(measured.report.targets.find((t) => t.label.includes("総作業時間"))!.status, "not_measured", "baseline alone is not a reduction");
  assert.deepEqual(measured.report.hypotheses.find((h) => h.id === "H5"), { id: "H5", statement: "根拠資料付きの差分表示に価値がある", supports: 1, refutes: 0, unclear: 0 });

  const after =((await (await call("GET", `${base()}/updates`)).json()) as { updates: UpdateSummaryView[] }).updates[0]!;
  assert.equal(after.documents[0]!.state, "in_review", "new fields still need a person");
  assert.ok(after.unreviewedCount > 0);
});

test("authentication, tenant isolation and roles are enforced at the boundary", async () => {
  const { call, r6 } = await setup();
  const documentId = await upload(call, buildFictionalR6Document(r6));
  const view = (await (await call("POST", `${base()}/patch-sets`, { token: "tok-staff", json: { updateId: SHOGU_R8_UPDATE_ID, sourceDocumentId: documentId, serviceType: SHOGU_R8_SERVICE } })).json()) as PatchSetView;
  const item = view.items[0]!;

  assert.equal((await call("GET", `${base()}/updates`, { token: null })).status, 401);
  assert.equal((await call("GET", `${base()}/updates`, { token: "forged" })).status, 401);
  assert.equal((await call("GET", `${base()}/updates`, { headers: { authorization: "Basic abc" }, token: null })).status, 401);
  assert.equal((await call("GET", `${base()}/updates`, { token: "tok-retired" })).status, 403, "inactive membership");
  // Another tenant's member: no access to tenant A, and tenant A's IDs do not exist in tenant B.
  assert.equal((await call("GET", `${base()}/patch-sets/${view.patchSetId}`, { token: "tok-manager-b" })).status, 403);
  assert.equal((await call("GET", `${base(B)}/patch-sets/${view.patchSetId}`, { token: "tok-manager-b" })).status, 404);
  assert.equal((await call("GET", `${base(B)}/documents/${documentId}/versions/1/file`, { token: "tok-manager-b" })).status, 404);
  assert.equal((await call("POST", `${base(B)}/patches/${item.patch.patchId}/approve`, { token: "tok-manager-b", json: { expectedUpdatedAt: item.patch.updatedAt } })).status, 404);
  assert.deepEqual(((await (await call("GET", `${base(B)}/documents`, { token: "tok-manager-b" })).json()) as { documents: unknown[] }).documents, []);
  // Roles: auditors and staff cannot decide.
  assert.equal((await call("POST", `${base()}/patches/${item.patch.patchId}/approve`, { token: "tok-auditor", json: { expectedUpdatedAt: item.patch.updatedAt } })).status, 403);
  assert.equal((await call("POST", `${base()}/patches/${item.patch.patchId}/reject`, { token: "tok-staff", json: { reason: "x", expectedUpdatedAt: item.patch.updatedAt } })).status, 403);
  assert.equal((await call("POST", `${base()}/documents?templateId=${SHOGU_R6_TEMPLATE_ID}&title=x&synthetic=confirmed`, { token: "tok-auditor", bytes: buildFictionalR6Document(r6) })).status, 403);
  assert.equal((await call("POST", `${base()}/measurements/timings`, { token: "tok-staff", json: { task: "total", mode: "mvp", durationMs: 1000 } })).status, 403);
});

test("bad requests and files are refused: URLs, traversal, wrong type, size, unconfirmed real data", async () => {
  const { call, r6 } = await setup();
  // No endpoint takes a URL to fetch; an attempt is just an unknown route.
  assert.equal((await call("POST", `${base()}/sources`, { json: { url: "http://169.254.169.254/latest/meta-data/" } })).status, 404);
  assert.equal((await call("GET", `${base()}/sources/${encodeURIComponent("https://example.com/x")}/original`)).status, 400);
  // Only originals referenced by an update are served.
  assert.equal((await call("GET", `${base()}/sources/${encodeURIComponent("egov:411M50000100037@0000000000000000")}/original`)).status, 404);
  assert.equal((await call("GET", `${base()}/documents/..%2F..%2Fetc/versions/1/file`)).status, 400);
  assert.equal((await call("GET", "/api/regulatory/tenants/../updates")).status, 404);
  assert.equal((await call("PUT", `${base()}/updates`)).status, 405);
  assert.equal((await call("POST", uploadPath(A), { token: "tok-staff", bytes: buildFictionalR6Document(r6) })).status, 400, "the uploader must confirm the data is fictional");
  assert.equal((await call("POST", uploadPath(A, "&synthetic=confirmed"), { token: "tok-staff", bytes: buildFictionalR6Document(r6), type: "text/html" })).status, 415);
  const tooLarge = await call("POST", uploadPath(A, "&synthetic=confirmed"), { token: "tok-staff", bytes: new Uint8Array(16), headers: { "content-length": String(64 * 1024 * 1024) } });
  assert.equal(tooLarge.status, 413);
  const corrupt = await call("POST", uploadPath(A, "&synthetic=confirmed"), { token: "tok-staff", bytes: new TextEncoder().encode("PK\u0003\u0004 broken") });
  assert.equal(corrupt.status, 400);
  assert.match(((await corrupt.json()) as { error: { message: string } }).error.message, /安全に読み取れませんでした/);
  const badJurisdiction = await call("POST", `${base()}/documents?templateId=${SHOGU_R6_TEMPLATE_ID}&title=x&jurisdiction=tokyo&synthetic=confirmed`, { token: "tok-staff", bytes: buildFictionalR6Document(r6) });
  assert.equal(badJurisdiction.status, 400);
  const notJson = await call("POST", `${base()}/patch-sets`, { token: "tok-staff", bytes: new TextEncoder().encode("{}"), type: "text/plain" });
  assert.equal(notJson.status, 415);
  const errorBody = (await (await call("GET", `${base()}/patch-sets/pset-unknown`)).json()) as { error: { code: string; requestId: string } };
  assert.equal(errorBody.error.code, "NOT_FOUND");
  assert.ok(errorBody.error.requestId);
});
