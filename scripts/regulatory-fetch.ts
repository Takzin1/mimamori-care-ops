/**
 * Fetches the official sources in the REGULATORY PATCH catalog into a local
 * registry (immutable originals + SHA-256) and optionally records the exact
 * responses as offline regression fixtures.
 *
 * Usage (network access to laws.e-gov.go.jp and www.mhlw.go.jp required;
 * behind an HTTPS proxy run with NODE_USE_ENV_PROXY=1):
 *   node scripts/regulatory-fetch.ts [--data .regulatory-data] [--only id,id]
 *                                    [--record-fixtures tests/fixtures/regulatory/official]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";

import { EvidenceTrail } from "../src/regulatory/evidence/evidence-trail.ts";
import { FileSystemBlobStore } from "../src/regulatory/registry/blob-store.ts";
import { SourceRegistry } from "../src/regulatory/registry/source-registry.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import type { FixtureEntry, FixtureManifest } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { JsonFileRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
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

const store = await JsonFileRegulatoryStore.open(join(dataDir, "registry.json"));
const evidence = new EvidenceTrail(store);
const registry = new SourceRegistry({ store, blobs: new FileSystemBlobStore(join(dataDir, "blobs")), evidence });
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
process.exitCode = failedCount ? 1 : 0;
