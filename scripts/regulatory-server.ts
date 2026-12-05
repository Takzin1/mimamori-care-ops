/**
 * Local verification server for REGULATORY PATCH — binds to 127.0.0.1 only.
 *
 *   node scripts/regulatory-server.ts [--data .regulatory-data] [--port 8787]
 *                                     [--offline-fixtures] [--seed-document]
 *
 * - Uses the registry filled by scripts/regulatory-fetch.ts (official files,
 *   SHA-256). With --offline-fixtures it loads the recorded official responses
 *   in tests/fixtures/regulatory/official instead of the network.
 * - Installs the single MVP use case (処遇改善計画書 R6 → R8, 訪問介護).
 *   The R6→R8 field mappings are verified by a FICTIONAL 監修者 persona so the
 *   demo can run end to end; in production a real reviewer verifies them.
 * - Personas are fictional; their tokens are random per start, kept in memory.
 * - Writes a fictional filled R6 document to <data>/samples/ for upload.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { InMemoryTenantMembershipDirectory } from "../src/access/in-memory-membership-directory.ts";
import { createLocalPersonas, LOCAL_TENANT } from "../src/regulatory/local/personas.ts";
import { SHOGU_R6_TEMPLATE_ID } from "../src/regulatory/mapping/profiles/shogu-plan.ts";
import { createRegulatoryModule } from "../src/regulatory/module.ts";
import { FileSystemBlobStore } from "../src/regulatory/registry/blob-store.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { JsonFileRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import { REGULATORY_UI_CSS } from "../src/regulatory/ui/styles.ts";
import { buildFictionalR6Document, installShoguR8UseCase } from "../src/regulatory/usecases/shogu-r8.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
};
const dataDir = resolve(root, arg("--data") ?? ".regulatory-data");
const port = Number(arg("--port") ?? 8787);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be 1024-65535");

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const INDEX = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0b2545">
<title>REGULATORY PATCH｜見守りくん 書類改定（検証版）</title>
<link rel="stylesheet" href="/styles.css">
<script type="module" src="/engine/regulatory/ui/entry-local.js"></script>
</head>
<body>
<div id="app"><p class="fw-loading">読み込み中…</p><noscript><p class="fw-loading">表示には JavaScript が必要です。</p></noscript></div>
</body>
</html>
`;

// ── data, use case and UI build ─────────────────────────────────────

const store = await JsonFileRegulatoryStore.open(join(dataDir, "registry.json"));
const blobs = new FileSystemBlobStore(join(dataDir, "blobs"));
const personas = createLocalPersonas(() => randomBytes(24).toString("base64url"));
const module = createRegulatoryModule({ store, blobs, memberships: new InMemoryTenantMembershipDirectory(personas.memberships) });

if ((await store.listRevisions("mhlw:shogu:plan-r8")).length === 0) {
  if (!process.argv.includes("--offline-fixtures")) {
    console.error("公式資料が未取得です。先に `NODE_USE_ENV_PROXY=1 node scripts/regulatory-fetch.ts` を実行するか、--offline-fixtures を付けて記録済みの公式資料で起動してください。");
    process.exit(1);
  }
  const fixtures = join(root, "tests", "fixtures", "regulatory", "official");
  const fetcher = new PoliteFetcher({ fetchImpl: fixtureFetch(fixtures), minIntervalMs: 0, sleep: async () => {} });
  const outcomes = await ingestCatalog({ catalog: SOURCE_CATALOG, fetcher, registry: module.registry });
  console.log(`記録済みの公式資料を読み込みました（${outcomes.length} 件）。`);
}

// --unverified-mappings: the national field mappings stay `candidate` until the
// 監修者 persona verifies them on the review screen (#/mappings).
const verifier = process.argv.includes("--unverified-mappings") ? null : "platform:kanshusha-kakuu";
const { revisions } = await installShoguR8UseCase(module, { author: "platform:profile-author", verifier });
const sample = buildFictionalR6Document(await module.registry.readOriginal(revisions.r6));
mkdirSync(join(dataDir, "samples"), { recursive: true });
const samplePath = join(dataDir, "samples", "shogu-plan-r6_fictional-houmon-kaigo.xlsx");
writeFileSync(samplePath, sample);
if (process.argv.includes("--seed-document") && (await store.listDocuments(LOCAL_TENANT)).length === 0) {
  const staff = personas.personas[0]!;
  await module.patches.registerUploadedDocument(
    LOCAL_TENANT,
    { templateId: SHOGU_R6_TEMPLATE_ID, title: "処遇改善計画書（令和６年度・みまもり訪問介護ステーション・架空）", bytes: sample, synthetic: true, jurisdiction: "local:131016" },
    staff.actorId,
  );
}

const uiDir = join(root, "dist", "regulatory-ui");
rmSync(uiDir, { recursive: true, force: true });
mkdirSync(uiDir, { recursive: true });
execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.regulatory-ui.json")], { stdio: "inherit" });
writeFileSync(join(uiDir, "styles.css"), REGULATORY_UI_CSS.trimStart());
const engineDir = join(uiDir, "engine");

// ── HTTP ────────────────────────────────────────────────────────────

const api = module.httpApi(personas.authenticator);
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const MAX_BODY = 16 * 1024 * 1024;

function send(res: ServerResponse, status: number, body: string | Uint8Array, type: string, extra: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", ...extra });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Uint8Array | null> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Uint8Array).byteLength;
    if (total > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Uint8Array);
  }
  // An exact-size copy: Buffer#slice is a view, and its .buffer can be Node's shared pool.
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const server = createServer(async (req, res) => {
  try {
    // DNS-rebinding guard: only our own loopback host names.
    if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 421, "Misdirected Request", "text/plain; charset=utf-8");
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/regulatory/")) {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      let body: Uint8Array | null;
      try {
        body = await readBody(req);
      } catch {
        return send(res, 413, JSON.stringify({ error: { code: "REQUEST_BODY_TOO_LARGE", message: "ファイルが大きすぎます。" } }), "application/json; charset=utf-8");
      }
      const response = await api.handle(new Request(url, { method: req.method, headers, body: body ? (body.buffer as ArrayBuffer) : undefined }));
      const out: Record<string, string> = {};
      response.headers.forEach((v, k) => (out[k] = v));
      res.writeHead(response.status, out);
      return res.end(new Uint8Array(await response.arrayBuffer()));
    }
    if (req.method !== "GET") return send(res, 405, "Method Not Allowed", "text/plain; charset=utf-8");
    if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 200, INDEX, "text/html; charset=utf-8", { "content-security-policy": CSP });
    if (url.pathname === "/styles.css") return send(res, 200, readFileSync(join(uiDir, "styles.css")), "text/css; charset=utf-8");
    if (url.pathname === "/local/personas") {
      const payload = { tenantId: LOCAL_TENANT, personas: personas.personas.map((p) => ({ id: p.principalId, label: p.label, roleLabel: p.roleLabel, tenantId: p.tenantId, token: p.token })) };
      return send(res, 200, JSON.stringify(payload), "application/json; charset=utf-8");
    }
    if (url.pathname.startsWith("/engine/") && url.pathname.endsWith(".js")) {
      const file = normalize(join(engineDir, decodeURIComponent(url.pathname.slice("/engine/".length))));
      if (!file.startsWith(engineDir + sep) || !existsSync(file)) return send(res, 404, "Not Found", "text/plain; charset=utf-8");
      return send(res, 200, readFileSync(file), "text/javascript; charset=utf-8");
    }
    return send(res, 404, "Not Found", "text/plain; charset=utf-8");
  } catch (failure) {
    console.error("request failed:", (failure as Error).name);
    if (!res.headersSent) send(res, 500, "Internal Server Error", "text/plain; charset=utf-8");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`REGULATORY PATCH 検証サーバー: http://127.0.0.1:${port}/`);
  console.log(`架空の記入済み書類（アップロード用）: ${samplePath}`);
  console.log("操作する人は画面右上で切り替えられます（事務担当・管理者・監査担当・監修者、すべて架空）。");
  if (!verifier) console.log("対応関係は未確認の状態です。監修者（架空）に切り替えて「対応関係の確認」で確認してください。");
});
