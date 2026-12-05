/**
 * Fetches the official sources in the REGULATORY PATCH catalog into a local
 * registry (immutable originals + SHA-256) and optionally records the exact
 * responses as offline regression fixtures.
 *
 * Usage (network access to laws.e-gov.go.jp and www.mhlw.go.jp required;
 * behind an HTTPS proxy run with NODE_USE_ENV_PROXY=1):
 *   node scripts/regulatory-fetch.ts [--data .regulatory-data] [--only id,id]
 *                                    [--record-fixtures tests/fixtures/regulatory/official]
 *                                    [--postgrest] [--install-use-case]
 *
 *   --postgrest         store into db/regulatory_store.sql of the Supabase project in
 *                       SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (the deployment's
 *                       variables) instead of the local --data directory
 *   --install-use-case  also register the 処遇改善計画書 R6 → R8 update (diff, templates,
 *                       requirements) and propose its field mappings as CANDIDATES.
 *                       They are never verified here: a platform reviewer verifies
 *                       them on the review screen (/api/regulatory/tenants/_platform/mappings).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";

import { InMemoryTenantMembershipDirectory } from "../src/access/in-memory-membership-directory.ts";
import { createRegulatoryModule } from "../src/regulatory/module.ts";
import { FileSystemBlobStore, type BlobStore } from "../src/regulatory/registry/blob-store.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import type { FixtureEntry, FixtureManifest } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { JsonFileRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import { PostgrestBlobStore, PostgrestRegulatoryStore } from "../src/regulatory/store/postgrest-regulatory-store.ts";
import type { RegulatoryStore } from "../src/regulatory/store/types.ts";
import { installShoguR8UseCase } from "../src/regulatory/usecases/shogu-r8.ts";
import { sha256Hex } from "../src/regulatory/util/text.ts";

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
}

const dataDir = arg("--data") ?? ".regulatory-data";
const fixtureDir = arg("--record-fixtures");
const only = arg("--only");

const recorded: FixtureEntry[] = [];
const recordingFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
  const response = await fetch(input, init);
  if (!fixtureDir || response.status !== 200) return response;
  const body = new Uint8Array(await response.arrayBuffer());
  const mediaType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
  const sha256 = sha256Hex(body);
  const url = String(input);
  const textual = /^text\/|^application\/(xml|json)$|\+xml$/.test(mediaType);
  const name = `${sha256.slice(0, 12)}-${basename(new URL(url).pathname) || "index"}${textual ? ".gz" : ""}`;
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(join(fixtureDir, name), textual ? gzipSync(body, { level: 9 }) : body);
  recorded.push({
    url,
    file: name,
    gzip: textual,
    sha256,
    mediaType,
    lastModified: response.headers.get("last-modified"),
    etag: response.headers.get("etag"),
    retrievedAt: new Date().toISOString(),
  });
  return new Response(body, { status: 200, headers: response.headers });
};

let store: RegulatoryStore;
let blobs: BlobStore;
if (process.argv.includes("--postgrest")) {
  const baseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceRoleKey) {
    console.error("--postgrest には SUPABASE_URL と SUPABASE_SERVICE_ROLE_KEY が必要です（値は表示しません）。");
    process.exit(2);
  }
  // Originals of several MB travel as base64 JSON: allow the maximum outbound timeout.
  const options = { baseUrl, serviceRoleKey, requestTimeoutMs: 60_000 };
  store = new PostgrestRegulatoryStore(options);
  blobs = new PostgrestBlobStore(options);
  console.log(`保存先: PostgreSQL（${new URL(baseUrl).host}・db/regulatory_store.sql）`);
} else {
  store = await JsonFileRegulatoryStore.open(join(dataDir, "registry.json"));
  blobs = new FileSystemBlobStore(join(dataDir, "blobs"));
}
// No memberships: this job only writes national data, never as a tenant.
const module = createRegulatoryModule({ store, blobs, memberships: new InMemoryTenantMembershipDirectory([]) });
const registry = module.registry;
const fetcher = new PoliteFetcher({ fetchImpl: recordingFetch, minIntervalMs: 2000 });

const outcomes = await ingestCatalog({
  catalog: SOURCE_CATALOG,
  fetcher,
  registry,
  ...(only ? { only: new Set(only.split(",")) } : {}),
});
for (const o of outcomes) {
  console.log(`${o.status.padEnd(12)} ${o.provenance.padEnd(25)} ${o.sourceId.padEnd(28)} ${o.contentHash?.slice(0, 12) ?? "-"} ${o.error ?? o.url}`);
}
if (fixtureDir) {
  const manifest: FixtureManifest = {
    recordedAt: new Date().toISOString(),
    attribution: "出典：厚生労働省ウェブサイト（https://www.mhlw.go.jp/）、e-Gov法令検索（デジタル庁 https://laws.e-gov.go.jp/）。取得したファイルを改変せずに保存しています。",
    entries: recorded,
  };
  writeFileSync(join(fixtureDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`recorded ${recorded.length} fixtures into ${fixtureDir}`);
}
const failedCount = outcomes.filter((o) => o.status === "failed").length;
if (process.argv.includes("--install-use-case") && failedCount === 0) {
  const { update, mappings } = await installShoguR8UseCase(module, { author: "platform:profile-author", verifier: null });
  const waiting = mappings.filter((m) => m.reviewStatus === "candidate").length;
  console.log(`改定情報を登録しました: ${update.title}`);
  console.log(`対応関係 ${mappings.length} 件（確認待ち ${waiting} 件）。確認は監修者が「対応関係の確認」画面で行います。`);
}
process.exitCode = failedCount ? 1 : 0;
