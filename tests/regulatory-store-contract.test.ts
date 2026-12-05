import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { RegulatoryConflictError, RegulatoryNotFoundError, RegulatoryStoreUnavailableError } from "../src/regulatory/errors.ts";
import { blobPathFor } from "../src/regulatory/registry/blob-store.ts";
import { PostgrestBlobStore, PostgrestRegulatoryStore } from "../src/regulatory/store/postgrest-regulatory-store.ts";
import type { PatchOperation } from "../src/regulatory/types.ts";
import { fromBase64, toBase64 } from "../src/regulatory/util/base64.ts";
import { sha256Hex } from "../src/regulatory/util/text.ts";

/**
 * Contract between src/regulatory/store/postgrest-regulatory-store.ts and
 * db/regulatory_store.sql, checked without a database (the real-Postgres run
 * is tests/regulatory-postgres.integration.test.ts).
 */
const SQL = await readFile(new URL("../db/regulatory_store.sql", import.meta.url), "utf8");
const ADAPTER = await readFile(new URL("../src/regulatory/store/postgrest-regulatory-store.ts", import.meta.url), "utf8");

test("every RPC the adapter calls is defined in SQL, SECURITY DEFINER, and executable only by service_role", () => {
  const called = new Set([...ADAPTER.matchAll(/"(regulatory_[a-z_]+)"/g)].map((m) => m[1]!));
  const defined = new Map([...SQL.matchAll(/create or replace function public\.(regulatory_[a-z_]+)\(p_payload jsonb\)\s*returns jsonb language (?:sql stable|plpgsql) security definer set search_path = public/g)].map((m) => [m[1]!, true]));
  const granted = new Set([...(/foreach fn in array array\[([\s\S]*?)\] loop/.exec(SQL)?.[1] ?? "").matchAll(/'(regulatory_[a-z_]+)'/g)].map((m) => m[1]!));
  assert.ok(called.size >= 40, `${called.size} RPCs`);
  for (const name of called) {
    assert.ok(defined.has(name), `${name} is defined as a SECURITY DEFINER jsonb RPC`);
    assert.ok(granted.has(name), `${name} is in the grant loop`);
  }
  for (const name of defined.keys()) assert.ok(granted.has(name), `${name} is granted to service_role only`);
  assert.match(SQL, /revoke execute on function public\.%I\(jsonb\) from public, anon, authenticated/);
});

test("every table: RLS on, no client access, read-only to service_role, and the immutable ones guarded", () => {
  const tables = [...SQL.matchAll(/create table if not exists public\.(regulatory_[a-z_]+)/g)].map((m) => m[1]!);
  assert.equal(tables.length, 14);
  const revokeAll = /revoke all on table ([\s\S]*?)\n\s*from public, anon, authenticated;/.exec(SQL)?.[1] ?? "";
  const revokeWrite = /revoke insert, update, delete, truncate on table ([\s\S]*?)\n\s*from service_role;/.exec(SQL)?.[1] ?? "";
  const grantSelect = /grant select on table ([\s\S]*?)\n\s*to service_role;/.exec(SQL)?.[1] ?? "";
  for (const table of tables) {
    assert.match(SQL, new RegExp(`alter table public\\.${table} enable row level security;`), `${table}: RLS`);
    for (const [name, list] of [["revoke all", revokeAll], ["revoke writes", revokeWrite], ["grant select", grantSelect]] as const) {
      assert.ok(list.includes(`public.${table}`), `${table}: ${name}`);
    }
  }
  assert.doesNotMatch(SQL, /grant (?:insert|update|delete|all)[^;]*to (?:anon|authenticated|service_role)/i);
  const immutable = /foreach t in array array\[([^\]]*)\] loop\s*execute format\('drop trigger if exists %I on public\.%I', t \|\| '_immutable'/.exec(SQL)?.[1] ?? "";
  for (const table of ["regulatory_document_versions", "regulatory_patch_sets", "regulatory_evidence", "regulatory_measurements", "regulatory_blobs"]) assert.ok(immutable.includes(`'${table}'`), `${table} is immutable`);
  // The invariants that do not depend on the application.
  assert.match(SQL, /check \(review_status <> 'verified' or \(verified_by is not null and verified_by <> proposed_by\)\)/);
  assert.match(SQL, /check \(encode\(pg_catalog\.sha256\(bytes\), 'hex'\) = sha256\)/);
  assert.match(SQL, /check \(status not in \('APPLIED', 'ROLLED_BACK'\) or \(/);
  assert.match(SQL, /regulatory_evidence_chain_broken/);
});

test("base64 round-trips every length and byte value (no Buffer, no atob)", () => {
  const sample = new Uint8Array(1031);
  for (let i = 0; i < sample.length; i++) sample[i] = (i * 151 + 7) & 255;
  for (const n of [0, 1, 2, 3, 4, 5, 64, 1030, 1031]) {
    const bytes = sample.slice(0, n);
    const encoded = toBase64(bytes);
    assert.equal(encoded, globalThis.btoa(String.fromCharCode(...bytes)), `length ${n}`);
    assert.deepEqual(fromBase64(encoded), bytes);
  }
  const big = new Uint8Array(200_003).map((_, i) => (i * 31) & 255);
  assert.deepEqual(fromBase64(toBase64(big)), big, "larger than one encoding chunk");
  assert.deepEqual(fromBase64("AAEC\nAw=="), new Uint8Array([0, 1, 2, 3]), "PostgreSQL line breaks are ignored");
  assert.throws(() => fromBase64("abc"));
  assert.throws(() => fromBase64("ab$="));
});

function fakeRest(handler: (name: string, payload: Record<string, unknown>) => { status?: number; body: unknown } | "throw") {
  const requests: Array<{ url: string; headers: Headers; payload: Record<string, unknown> }> = [];
  const fetchImpl = async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const parsed = JSON.parse(String(init.body)) as { p_payload: Record<string, unknown> };
    requests.push({ url, headers: new Headers(init.headers), payload: parsed.p_payload });
    const result = handler(url.slice(url.lastIndexOf("/") + 1), parsed.p_payload);
    if (result === "throw") throw new TypeError("network down");
    return new Response(typeof result.body === "string" ? result.body : JSON.stringify(result.body), { status: result.status ?? 200 });
  };
  const options = { baseUrl: "https://db.example.test/", serviceRoleKey: "service-role-test", fetchImpl };
  return { requests, store: new PostgrestRegulatoryStore(options), blobs: new PostgrestBlobStore(options) };
}

test("adapter: single-object RPCs with the service role; conflicts and failures map to the module's errors", async () => {
  const conflicts: Record<string, string> = { regulatory_update_patch: "patch_status_changed", regulatory_advance_document_version: "document_version_stale", regulatory_put_mapping: "duplicate", regulatory_insert_document: "made_up" };
  const { requests, store } = fakeRest((name) => (conflicts[name] ? { body: { conflict: conflicts[name] } } : name === "regulatory_list_documents" ? { body: { documents: [] } } : { body: { document: null } }));
  assert.deepEqual(await store.listDocuments("facility-a"), []);
  assert.equal(await store.getDocument("facility-a", "doc-1"), null);
  const request = requests[0]!;
  assert.equal(request.url, "https://db.example.test/rest/v1/rpc/regulatory_list_documents");
  assert.equal(request.headers.get("apikey"), "service-role-test");
  assert.equal(request.headers.get("authorization"), "Bearer service-role-test");
  assert.deepEqual(request.payload, { tenantId: "facility-a" }, "the tenant is always part of a tenant lookup");

  const patch = { tenantId: "facility-a", patchId: "p1", status: "APPROVED", updatedAt: "2026-12-05T00:00:00.000Z" } as PatchOperation;
  await assert.rejects(store.updatePatch(patch, { updatedAt: patch.updatedAt, status: "PATCH_PROPOSED" }), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "patch_status_changed");
  await assert.rejects(store.advanceDocumentVersion("facility-a", "d", 1, 2), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "document_version_stale");
  await assert.rejects(store.putMapping({ mappingId: "m" } as never, 1), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "duplicate");
  await assert.rejects(store.insertDocument({ tenantId: "facility-a" } as never), RegulatoryStoreUnavailableError, "an unknown conflict is not trusted");

  // Absent filter keys do not filter; a present null does.
  await store.listDiffs({ toRevisionId: "r8" }).catch(() => undefined);
  await store.listDiffs({ fromRevisionId: null, toRevisionId: "r8" }).catch(() => undefined);
  assert.deepEqual(requests.at(-2)!.payload, { toRevisionId: "r8" });
  assert.deepEqual(requests.at(-1)!.payload, { fromRevisionId: null, toRevisionId: "r8" });

  for (const failure of ["throw", { status: 500, body: { message: "boom" } }, { body: "not json" }, { body: [1, 2] }] as const) {
    const { store: broken } = fakeRest(() => failure);
    await assert.rejects(broken.listUpdates(), RegulatoryStoreUnavailableError);
  }
  const { store: shapeless } = fakeRest(() => ({ body: { updates: null } }));
  await assert.rejects(shapeless.listUpdates(), RegulatoryStoreUnavailableError);
});

test("blob adapter: the hash is checked on write and every read is verified", async () => {
  const bytes = new TextEncoder().encode("公式様式の原本（テスト）");
  const hash = sha256Hex(bytes);
  const stored = new Map<string, string>();
  const { blobs, requests } = fakeRest((name, payload) => {
    if (name === "regulatory_put_blob") {
      const b64 = payload.bytesBase64 as string;
      const h = sha256Hex(fromBase64(b64));
      const created = !stored.has(h);
      stored.set(h, b64);
      return { body: { hash: h, created } };
    }
    if (name === "regulatory_get_blob") return { body: { bytesBase64: stored.get(payload.hash as string) ?? null } };
    return { body: { exists: stored.has(payload.hash as string) } };
  });
  assert.deepEqual(await blobs.put(bytes), { hash, path: blobPathFor(hash), created: true });
  assert.equal((await blobs.put(bytes)).created, false);
  assert.deepEqual(await blobs.get(blobPathFor(hash)), bytes);
  assert.equal(await blobs.has(blobPathFor(hash)), true);
  assert.equal(requests.at(-1)!.payload.hash, hash);
  await assert.rejects(blobs.get(blobPathFor("0".repeat(64))), RegulatoryNotFoundError);
  await assert.rejects(blobs.get("../../etc/passwd"), RegulatoryNotFoundError, "only content-addressed paths");

  stored.set(hash, toBase64(new TextEncoder().encode("改ざんされた内容")));
  await assert.rejects(blobs.get(blobPathFor(hash)), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "document_hash_mismatch");

  const { blobs: lying } = fakeRest(() => ({ body: { hash: "f".repeat(64), created: true } }));
  await assert.rejects(lying.put(bytes), (e: unknown) => e instanceof RegulatoryConflictError && e.reason === "document_hash_mismatch");
});
