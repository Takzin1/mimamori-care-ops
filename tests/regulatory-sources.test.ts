import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { SourceFetchError, SourcePolicyError } from "../src/regulatory/errors.ts";
import { EvidenceTrail, PLATFORM_TENANT } from "../src/regulatory/evidence/evidence-trail.ts";
import { InMemoryBlobStore } from "../src/regulatory/registry/blob-store.ts";
import { SourceRegistry, extractionStatusFor } from "../src/regulatory/registry/source-registry.ts";
import { assertAllowedSourceUrl, isAllowedSourceUrl, isNonPublicAddress } from "../src/regulatory/security/url-policy.ts";
import { PAGES, SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { parseLawDataXml } from "../src/regulatory/sources/egov-adapter.ts";
import { InMemoryFetchCache, PoliteFetcher, type FetchedResource } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch, loadFixtureManifest, readFixtureBody } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { classifyMhlwDocument, extractOfficialLinks } from "../src/regulatory/sources/mhlw-adapter.ts";
import { InMemoryRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import { sha256Hex } from "../src/regulatory/util/text.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/regulatory/official", import.meta.url));
const OK = "https://www.mhlw.go.jp/content/12404000/001683104.xlsx";
const noSleep = async () => {};

function fetcherWith(fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>, extra: Partial<ConstructorParameters<typeof PoliteFetcher>[0]> = {}) {
  return new PoliteFetcher({ fetchImpl, minIntervalMs: 0, backoffMs: 1, sleep: noSleep, ...extra });
}

function world() {
  const store = new InMemoryRegulatoryStore();
  const blobs = new InMemoryBlobStore();
  const evidence = new EvidenceTrail(store);
  const registry = new SourceRegistry({ store, blobs, evidence });
  return { store, blobs, evidence, registry };
}

function resource(bytes: Uint8Array, url = OK, mediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"): FetchedResource {
  return { requestedUrl: url, url, status: 200, bytes, mediaType, etag: null, lastModified: null, retrievedAt: new Date().toISOString(), notModified: false, attempts: 1 };
}

// ---------------------------------------------------------------- URL policy (SSRF)

test("URL policy allows only https official hosts and path prefixes", () => {
  assert.equal(assertAllowedSourceUrl(`${OK}#frag`).href, OK);
  assert.ok(isAllowedSourceUrl("https://laws.e-gov.go.jp/api/2/law_data/411M50000100037_20240401_506M60000100016"));
  const refused: [string, string][] = [
    ["http://www.mhlw.go.jp/content/a.xlsx", "https_required"],
    ["https://www.mhlw.go.jp:8443/content/a.xlsx", "port_not_allowed"],
    ["https://user:pw@www.mhlw.go.jp/content/a.xlsx", "credentials_in_url"],
    ["https://127.0.0.1/content/a.xlsx", "ip_literal"],
    ["https://[::1]/content/a.xlsx", "ip_literal"],
    ["https://2130706433/content/a.xlsx", "ip_literal"],
    ["https://169.254.169.254/latest/meta-data/", "ip_literal"],
    ["https://evil.example/content/a.xlsx", "host_not_allowed"],
    ["https://www.mhlw.go.jp.evil.example/content/a.xlsx", "host_not_allowed"],
    ["https://www.mhlw.go.jp/admin/secret", "path_not_allowed"],
    // WHATWG URL resolves "%2e%2e" itself; encoded separators that it keeps are refused explicitly.
    ["https://www.mhlw.go.jp/content/%2e%2e/admin", "path_not_allowed"],
    ["https://www.mhlw.go.jp/content/a%2f..%2fadmin", "encoded_path_separator"],
    ["https://www.mhlw.go.jp/content/a%5c..%5cadmin", "encoded_path_separator"],
    ["https://www.mhlw.go.jp/content/a\\b", "control_or_backslash"],
    ["https://www.mhlw.go.jp/content/a\nb", "control_or_backslash"],
    ["file:///etc/passwd", "https_required"],
    ["not a url", "unparseable"],
    [`https://www.mhlw.go.jp/content/${"a".repeat(2100)}`, "invalid_length"],
  ];
  for (const [url, reason] of refused) {
    assert.throws(() => assertAllowedSourceUrl(url), (e: unknown) => e instanceof SourcePolicyError && e.reason === reason, url);
  }
  // "/content/../admin" is normalized by URL before the prefix check.
  assert.equal(isAllowedSourceUrl("https://www.mhlw.go.jp/content/../admin"), false);
  for (const address of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.1.2.3"]) {
    assert.equal(isNonPublicAddress(address), true, address);
  }
  assert.equal(isNonPublicAddress("203.0.113.9".replace("203.0.113", "8.8.8")), false);
});

// ---------------------------------------------------------------- fetcher

test("fetch success returns bytes, validators and the final URL", async () => {
  const body = new TextEncoder().encode("official");
  const f = fetcherWith(async () => new Response(body, { status: 200, headers: { "content-type": "application/pdf", etag: '"e1"', "last-modified": "Fri, 13 Mar 2026 00:00:00 GMT" } }));
  const got = await f.get({ url: OK });
  assert.deepEqual([...got.bytes], [...body]);
  assert.equal(got.mediaType, "application/pdf");
  assert.equal(got.etag, '"e1"');
  assert.equal(got.attempts, 1);
});

test("fetch failures: 404 is not retried, 503 is retried, network errors surface after bounded retries", async () => {
  let calls = 0;
  const notFound = fetcherWith(async () => {
    calls += 1;
    return new Response(null, { status: 404 });
  });
  await assert.rejects(notFound.get({ url: OK }), (e: unknown) => e instanceof SourceFetchError && e.reason === "http_status" && e.status === 404);
  assert.equal(calls, 1);

  calls = 0;
  const flaky = fetcherWith(async () => {
    calls += 1;
    return calls < 3 ? new Response(null, { status: 503 }) : new Response("ok", { status: 200 });
  });
  const got = await flaky.get({ url: OK });
  assert.equal(got.attempts, 3);

  calls = 0;
  const down = fetcherWith(async () => {
    calls += 1;
    throw new TypeError("fetch failed");
  });
  await assert.rejects(down.get({ url: OK }), (e: unknown) => e instanceof SourceFetchError && e.reason === "network");
  assert.equal(calls, 3);
});

test("fetch timeout aborts each attempt and is reported as timeout", async () => {
  const slow = fetchHang();
  const f = fetcherWith(slow, { timeoutMs: 20, maxAttempts: 2 });
  await assert.rejects(f.get({ url: OK }), (e: unknown) => e instanceof SourceFetchError && e.reason === "timeout");
});

function fetchHang() {
  return (_input: string | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
}

test("redirects are re-validated on every hop; a redirect off the allowlist is refused", async () => {
  const f = fetcherWith(async (input) => {
    const url = String(input);
    if (url.endsWith("/stf/old.html")) return new Response(null, { status: 301, headers: { location: "/shogu-kaizen/apply.html" } });
    if (url.endsWith("/shogu-kaizen/apply.html")) return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    if (url.endsWith("/stf/evil.html")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    return new Response(null, { status: 404 });
  });
  const ok = await f.get({ url: "https://www.mhlw.go.jp/stf/old.html" });
  assert.equal(ok.url, PAGES.shoguApply);
  await assert.rejects(f.get({ url: "https://www.mhlw.go.jp/stf/evil.html" }), SourcePolicyError);
});

test("size limits hold for declared and undeclared (streamed) bodies", async () => {
  const big = new Uint8Array(64);
  const declared = fetcherWith(async () => new Response(big, { status: 200, headers: { "content-length": "64" } }), { maxBytes: 32 });
  await assert.rejects(declared.get({ url: OK }), (e: unknown) => e instanceof SourceFetchError && e.reason === "too_large");
  const streamed = fetcherWith(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < 8; i += 1) controller.enqueue(new Uint8Array(16));
            controller.close();
          },
        }),
        { status: 200 },
      ),
    { maxBytes: 32 },
  );
  await assert.rejects(streamed.get({ url: OK }), (e: unknown) => e instanceof SourceFetchError && e.reason === "too_large");
});

test("conditional GET: a 304 reuses the cached bytes and per-host spacing is enforced", async () => {
  const sent: Record<string, string>[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const f = new PoliteFetcher({
    fetchImpl: async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      sent.push(headers);
      if (headers["if-none-match"] === '"v1"') return new Response(null, { status: 304 });
      return new Response("v1", { status: 200, headers: { etag: '"v1"' } });
    },
    cache: new InMemoryFetchCache(),
    minIntervalMs: 2000,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  const first = await f.get({ url: OK });
  const second = await f.get({ url: OK });
  assert.equal(first.notModified, false);
  assert.equal(second.notModified, true);
  assert.equal(new TextDecoder().decode(second.bytes), "v1");
  assert.equal(sent[1]!["if-none-match"], '"v1"');
  assert.deepEqual(sleeps, [2000]);
  assert.match(sent[0]!["user-agent"]!, /MimamoriRegulatoryPatch/);
});

// ---------------------------------------------------------------- registry

test("registry: duplicates are idempotent, a replaced file at the same URL becomes a superseding revision", async () => {
  const { registry, store, evidence } = world();
  await registry.defineSource({ sourceId: "mhlw:test:form", sourceType: "official_form", sourceUrl: OK, documentTitle: "様式", issuingAuthority: "厚生労働省" });
  const v1 = await registry.record("mhlw:test:form", resource(new TextEncoder().encode("version-1")));
  const again = await registry.record("mhlw:test:form", resource(new TextEncoder().encode("version-1")));
  assert.equal(v1.created, true);
  assert.equal(again.created, false);
  assert.equal(again.revision.revisionId, v1.revision.revisionId);
  const v2 = await registry.record("mhlw:test:form", resource(new TextEncoder().encode("version-2")));
  assert.equal(v2.created, true);
  assert.equal(v2.revision.supersedesRevisionId, v1.revision.revisionId);
  assert.equal(v2.revision.contentHash, sha256Hex(new TextEncoder().encode("version-2")));
  assert.equal((await store.listRevisions("mhlw:test:form")).length, 2);
  // Both originals are still readable and verified.
  assert.equal(new TextDecoder().decode(await registry.readOriginal(v1.revision.revisionId)), "version-1");
  const trail = await store.listEvidence(PLATFORM_TENANT);
  assert.deepEqual(trail.map((e) => e.type), ["source_revision_registered", "source_revision_registered", "source_revision_superseded"]);
  assert.deepEqual(await evidence.verify(PLATFORM_TENANT), { ok: true, count: 3, brokenAtSeq: null });
});

test("registry: revisions are immutable and corrupted originals are detected on read", async () => {
  const { registry, store, blobs } = world();
  await registry.defineSource({ sourceId: "mhlw:test:form", sourceType: "official_form", sourceUrl: OK, documentTitle: "様式", issuingAuthority: "厚生労働省" });
  const { revision } = await registry.record("mhlw:test:form", resource(new TextEncoder().encode("original")));
  await assert.rejects(store.insertRevision({ ...revision, contentHash: "0".repeat(64) }));
  blobs.corruptForTest(revision.originalFilePath);
  await assert.rejects(registry.readOriginal(revision.revisionId));
});

test("registry: undefined or non-official sources are refused; dates are never invented", async () => {
  const { registry } = world();
  await assert.rejects(registry.defineSource({ sourceId: "x:evil", sourceType: "reference", sourceUrl: "https://evil.example/content/a", documentTitle: "x", issuingAuthority: "x" }));
  await assert.rejects(registry.record("not-defined", resource(new Uint8Array([1]))));
  await registry.defineSource({ sourceId: "mhlw:test:form", sourceType: "official_form", sourceUrl: OK, documentTitle: "様式", issuingAuthority: "厚生労働省" });
  const fetched = { ...resource(new Uint8Array([1])), lastModified: "Fri, 13 Mar 2026 00:00:00 GMT" };
  const { revision } = await registry.record("mhlw:test:form", fetched);
  assert.equal(revision.publishedAt, null, "HTTP Last-Modified is not a publication date");
  assert.equal(revision.httpLastModified, "Fri, 13 Mar 2026 00:00:00 GMT");
  assert.equal(revision.effectiveAt, null);
  assert.equal(revision.promulgatedAt, null);
});

test("legal force follows source type; formats outside the MVP are flagged, not guessed", async () => {
  const { registry } = world();
  const notice = await registry.defineSource({ sourceId: "mhlw:test:notice", sourceType: "notice", sourceUrl: OK, documentTitle: "通知", issuingAuthority: "厚生労働省" });
  const law = await registry.defineSource({ sourceId: "egov:test", sourceType: "ministerial_ordinance", sourceUrl: "https://laws.e-gov.go.jp/law/411M50000100037", documentTitle: "省令", issuingAuthority: "e-Gov" });
  const qa = await registry.defineSource({ sourceId: "mhlw:test:qa", sourceType: "qa", sourceUrl: OK, documentTitle: "QA", issuingAuthority: "厚生労働省" });
  assert.deepEqual([law.legalForce, notice.legalForce, qa.legalForce], ["law", "administrative_guidance", "interpretive_qa"]);
  assert.equal(extractionStatusFor("application/vnd.ms-excel", "https://www.mhlw.go.jp/content/a.xls").status, "unsupported_format");
  assert.equal(extractionStatusFor("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", OK).status, "pending");
});

// ---------------------------------------------------------------- adapters on recorded official responses

test("recorded official fixtures are pinned by SHA-256", () => {
  const manifest = loadFixtureManifest(FIXTURES);
  assert.ok(manifest.entries.length >= 12);
  for (const entry of manifest.entries) {
    assert.equal(sha256Hex(readFixtureBody(FIXTURES, entry)), entry.sha256, entry.url);
    assert.ok(isAllowedSourceUrl(entry.url), entry.url);
  }
});

test("MHLW pages: official links are extracted with their heading; off-site links are dropped", () => {
  const manifest = loadFixtureManifest(FIXTURES);
  const page = manifest.entries.find((e) => e.url === PAGES.r8Kaitei)!;
  const html = new TextDecoder().decode(readFixtureBody(FIXTURES, page));
  const links = extractOfficialLinks(html, PAGES.r8Kaitei);
  const plan = links.find((l) => l.url === "https://www.mhlw.go.jp/content/12404000/001683104.xlsx");
  assert.ok(plan, "R8 plan form is linked from the R8 revision page");
  assert.match(plan.text, /処遇改善計画書/);
  assert.ok(links.every((l) => isAllowedSourceUrl(l.url)));
  assert.equal(classifyMhlwDocument("令和８年度介護職員等処遇改善加算に関するＱ＆Ａ（第１版）", "https://www.mhlw.go.jp/content/a.pdf"), "qa");
});

test("e-Gov law_data XML parses to revision metadata from the API, not from guesses", () => {
  const manifest = loadFixtureManifest(FIXTURES);
  const entry = manifest.entries.find((e) => e.url.includes("411M50000100037_20240601_506M60000100016"))!;
  const data = parseLawDataXml(readFixtureBody(FIXTURES, entry));
  assert.equal(data.revisionInfo.law_revision_id, "411M50000100037_20240601_506M60000100016");
  assert.equal(data.revisionInfo.amendment_enforcement_date, "2024-06-01");
  assert.equal(data.revisionInfo.amendment_promulgate_date, "2024-01-25");
  assert.equal(data.lawInfo.law_num, "平成十一年厚生省令第三十七号");
});

test("catalog ingest (offline replay): provenance, supersession, unsupported .xls and isolated failures", async () => {
  const { registry, store, evidence } = world();
  const outage = new Map([["https://www.mhlw.go.jp/content/12404000/001675711.pdf", { status: 503 }]]);
  const fetcher = new PoliteFetcher({ fetchImpl: fixtureFetch(FIXTURES, { overrides: outage }), minIntervalMs: 0, backoffMs: 1, sleep: noSleep });
  const outcomes = await ingestCatalog({ catalog: SOURCE_CATALOG, fetcher, registry });

  const qa = outcomes.find((o) => o.sourceId === "mhlw:shogu:qa-r8")!;
  assert.equal(qa.status, "failed", "Q&A outage is reported");
  const others = outcomes.filter((o) => o.sourceId !== "mhlw:shogu:qa-r8");
  assert.ok(others.every((o) => o.status === "new_revision"), "other sources still ingest");
  assert.ok(outcomes.filter((o) => o.url.includes("/content/") || o.url.includes("/download/")).filter((o) => o.status !== "failed").every((o) => o.provenance === "linked_from_official_page"));

  const plans = (await store.listRevisions("mhlw:shogu:plan-r8")).sort((a, b) => a.retrievedAt.localeCompare(b.retrievedAt));
  assert.equal(plans.length, 2);
  assert.equal(plans[1]!.supersedesRevisionId, plans[0]!.revisionId, "portal v4 supersedes the first R8 publication");
  assert.equal(plans[1]!.effectiveAt, "2026-04-01");
  const xls = (await store.listRevisions("mhlw:taisei:forms-r8"))[0]!;
  assert.equal(xls.extractionStatus, "unsupported_format");
  const laws = await store.listRevisions("egov:411M50000100037");
  assert.deepEqual(laws.map((r) => r.effectiveAt).sort(), ["2024-04-01", "2024-06-01", "2025-04-01"]);
  assert.ok(laws.every((r) => r.upstreamRevisionId?.startsWith("411M50000100037_")));
  assert.equal((await evidence.verify(PLATFORM_TENANT)).ok, true);

  // Re-running is idempotent: nothing new is recorded.
  const rerun = await ingestCatalog({ catalog: SOURCE_CATALOG, fetcher: new PoliteFetcher({ fetchImpl: fixtureFetch(FIXTURES), minIntervalMs: 0, sleep: noSleep }), registry });
  assert.ok(rerun.filter((o) => o.sourceId !== "mhlw:shogu:qa-r8").every((o) => o.status === "unchanged"));
});
