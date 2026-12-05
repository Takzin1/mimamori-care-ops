/**
 * REGULATORY PATCH — End-to-End run on the real R6 → R8 revision of
 * 処遇改善計画書（別紙様式２, 介護職員等処遇改善加算）, service 訪問介護.
 *
 *   NODE_USE_ENV_PROXY=1 node scripts/regulatory-e2e.ts      # live fetch from mhlw.go.jp / laws.e-gov.go.jp
 *   node scripts/regulatory-e2e.ts --offline-fixtures         # the recorded official responses instead
 *   options: --data .regulatory-data  --out <dir>  --no-fetch  --no-libreoffice
 *
 * Steps (all decisions go through the HTTP API with fictional personas, the
 * same path as the UI):
 *   1 fetch official sources into the registry (SHA-256, immutable originals)
 *   2 compare R6/R8 official forms, register the update with its basis
 *   3 the preparer uploads a FICTIONAL filled R6 form (no real person's data)
 *   4 migration proposal: carry-over / review / new-entry items, only what changed
 *   5 the preparer enters what the new form needs; the supervisor approves
 *   6 the supervisor applies → a new version of the official R8 form
 *   7 export: xlsx, change history CSV/JSON, evidence bundle
 *   8 verify: only input cells changed (formulas, styles and other parts
 *     untouched), values read back, evidence hash chains intact, and — when
 *     LibreOffice is installed — the workbook opens and dependent formulas on
 *     other sheets recalculate with the written values
 *   9 write report.json / report.md (system processing times only; the human
 *     time reduction stays 未計測 until people are timed)
 *
 * The R6→R8 field mappings are proposed as candidates and verified through
 * the platform review API (`/api/regulatory/tenants/_platform/mappings`) by a
 * FICTIONAL 監修者 persona ("platform:kanshusha-kakuu"), the same path a real
 * reviewer uses on the review screen. Exit code 1 if any check fails.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { InMemoryTenantMembershipDirectory } from "../src/access/in-memory-membership-directory.ts";
import { editLocations, xlsxAdapter } from "../src/regulatory/documents/formats.ts";
import { PLATFORM_TENANT } from "../src/regulatory/evidence/evidence-trail.ts";
import { createLocalPersonas } from "../src/regulatory/local/personas.ts";
import { SHOGU_R6_TEMPLATE_ID, SHOGU_R8_TEMPLATE } from "../src/regulatory/mapping/profiles/shogu-plan.ts";
import { createRegulatoryModule } from "../src/regulatory/module.ts";
import { FileSystemBlobStore } from "../src/regulatory/registry/blob-store.ts";
import type { MappingReviewListView, MeasurementKpiView, PatchSetView, UpdateSummaryView } from "../src/regulatory/service/views.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog, type IngestOutcome } from "../src/regulatory/sources/ingest.ts";
import { JsonFileRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import type { FieldValue } from "../src/regulatory/types.ts";
import { buildFictionalR6Document, FICTIONAL_R6_VALUES, installShoguR8UseCase, SHOGU_R8_SERVICE, SHOGU_R8_UPDATE_ID } from "../src/regulatory/usecases/shogu-r8.ts";
import { sha256Hex } from "../src/regulatory/util/text.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
};
const flag = (name: string) => process.argv.includes(name);
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const dataDir = resolve(root, arg("--data") ?? ".regulatory-data");
const startedAt = new Date();
const runId = startedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const outDir = resolve(root, arg("--out") ?? join(dataDir, "e2e", runId));
const tenantId = `e2e-${runId.toLowerCase()}`;
mkdirSync(outDir, { recursive: true });

/**
 * What the fictional office's preparer enters for items the new form needs.
 * All values are fictional: 0000000000000 is not a valid 法人番号 (it is a
 * placeholder), and the unit counts are invented.
 */
const PREPARER_INPUT: Record<string, { value: FieldValue; reason: string }> = {
  corp_number: { value: "0000000000000", reason: "架空の法人（法人番号の代わりのダミー値）" },
  confirm_preventive: { value: "✓", reason: "架空の事業所は訪問介護1事業所のみで、記入漏れなし" },
  confirm_short: { value: "✓", reason: "同上" },
  confirm_sogo: { value: "✓", reason: "同上" },
  confirm_other: { value: "✓", reason: "同上" },
  fac_service: { value: "訪問介護", reason: "令和８年度様式のサービス一覧で同じ名称を確認" },
  fac_total_units: { value: 248000, reason: "架空：処遇改善加算を除く総単位数で再計算" },
  fac_kasan_units: { value: 41250, reason: "架空：処遇改善加算の加算単位数だけで再計算" },
};

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "OK  " : "FAIL"} ${name} — ${detail}`);
};
const timings: Array<{ step: string; ms: number }> = [];
async function timed<T>(step: string, work: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const result = await work();
  timings.push({ step, ms: Math.round(performance.now() - t0) });
  return result;
}

// ── 1. official sources ─────────────────────────────────────────────

const store = await JsonFileRegulatoryStore.open(join(dataDir, "registry.json"));
const blobs = new FileSystemBlobStore(join(dataDir, "blobs"));
const personas = createLocalPersonas(() => randomBytes(24).toString("base64url"), tenantId);
const module = createRegulatoryModule({ store, blobs, memberships: new InMemoryTenantMembershipDirectory(personas.memberships) });
type Persona = (typeof personas.personas)[0];
const [staff, manager, auditor, reviewer] = personas.personas as [Persona, Persona, Persona, Persona];

let fetchMode: "live" | "offline_fixtures" | "registry_only" = "registry_only";
let outcomes: IngestOutcome[] = [];
if (!flag("--no-fetch")) {
  fetchMode = flag("--offline-fixtures") ? "offline_fixtures" : "live";
  const fetcher =
    fetchMode === "live"
      ? new PoliteFetcher({ minIntervalMs: 2000 })
      : new PoliteFetcher({ fetchImpl: fixtureFetch(join(root, "tests", "fixtures", "regulatory", "official")), minIntervalMs: 0, sleep: async () => {} });
  outcomes = await timed("1. 公式資料の取得・保存", () => ingestCatalog({ catalog: SOURCE_CATALOG, fetcher, registry: module.registry }));
  for (const o of outcomes) console.log(`     ${o.status.padEnd(12)} ${o.sourceId.padEnd(28)} ${o.contentHash?.slice(0, 12) ?? "-"} ${o.error ?? ""}`);
  const failed = outcomes.filter((o) => o.status === "failed");
  check("公式資料の取得", failed.length === 0, `${outcomes.length} 件（新しい版 ${outcomes.filter((o) => o.status === "new_revision").length}・変更なし ${outcomes.filter((o) => o.status === "unchanged").length}・失敗 ${failed.length}）`);
}

// ── 2. diff and update ──────────────────────────────────────────────

const installed = await timed("2. 新旧様式の比較・改定情報の登録", () => installShoguR8UseCase(module, { author: "platform:profile-author", verifier: null }));
const r6 = await module.registry.readOriginal(installed.revisions.r6);
const r8 = await module.registry.readOriginal(installed.revisions.r8);
const diffs = await store.listDiffs({ fromRevisionId: installed.revisions.r6, toRevisionId: installed.revisions.r8 });
const diffKinds = diffs.reduce<Record<string, number>>((acc, d) => ((acc[d.kind] = (acc[d.kind] ?? 0) + 1), acc), {});

// ── HTTP client over the real API ───────────────────────────────────

const api = module.httpApi(personas.authenticator);
const base = `/api/regulatory/tenants/${tenantId}`;
async function call(token: string, method: string, path: string, body?: { json?: unknown; bytes?: Uint8Array }): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  let payload: ArrayBuffer | string | undefined;
  if (body?.json !== undefined) {
    headers.set("content-type", "application/json");
    payload = JSON.stringify(body.json);
  } else if (body?.bytes) {
    headers.set("content-type", XLSX);
    payload = new Uint8Array(body.bytes).buffer;
  }
  return api.handle(new Request(`http://127.0.0.1${path}`, { method, headers, body: payload }));
}
async function json<T>(response: Response, expected: number, what: string): Promise<T> {
  if (response.status !== expected) throw new Error(`${what}: HTTP ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

// ── 2b. the 監修者 verifies the national mappings (platform review API) ──

const platformBase = `/api/regulatory/tenants/${PLATFORM_TENANT}`;
const mappingReview = await timed("2b. 対応関係の確認（監修者・API）", async () => {
  const before = await json<MappingReviewListView>(await call(reviewer.token, "GET", `${platformBase}/mappings`), 200, "mappings");
  const candidates = before.mappings.filter((m) => m.reviewStatus === "candidate" && m.target.templateId === SHOGU_R8_TEMPLATE.templateId);
  // An office supervisor is not a platform reviewer.
  const officeAttempt = candidates[0] ? (await call(manager.token, "POST", `${platformBase}/mappings/${candidates[0].mappingId}/verify`, { json: { expectedVersion: candidates[0].mappingVersion } })).status : 403;
  for (const m of candidates) {
    await json(await call(reviewer.token, "POST", `${platformBase}/mappings/${m.mappingId}/verify`, { json: { expectedVersion: m.mappingVersion, note: "E2E：公式様式の該当欄と根拠資料を確認（架空の監修者）" } }), 200, `verify ${m.target.fieldId}`);
  }
  const after = await json<MappingReviewListView>(await call(reviewer.token, "GET", `${platformBase}/mappings`), 200, "mappings");
  const forR8 = after.mappings.filter((m) => m.target.templateId === SHOGU_R8_TEMPLATE.templateId);
  return { verifiedNow: candidates.length, total: forR8.length, verified: forR8.filter((m) => m.reviewStatus === "verified").length, verifiers: [...new Set(forR8.map((m) => m.verifiedBy))], officeAttempt };
});
check(
  "対応関係の確認（監修者・API）",
  mappingReview.verified === mappingReview.total && mappingReview.total === SHOGU_R8_TEMPLATE.fields.length && mappingReview.officeAttempt === 403 && mappingReview.verifiers.every((v) => v !== "platform:profile-author"),
  `確認済み ${mappingReview.verified}/${mappingReview.total}（今回確認 ${mappingReview.verifiedNow}・確認者 ${mappingReview.verifiers.join("、")}）／事業所の管理者による確認は HTTP ${mappingReview.officeAttempt}`,
);

// ── 3. upload the fictional R6 document ─────────────────────────────

const r6Filled = buildFictionalR6Document(r6);
writeFileSync(join(outDir, "input_shogu-plan-r6_fictional.xlsx"), r6Filled);
const title = encodeURIComponent("処遇改善計画書（令和６年度・みまもり訪問介護ステーション・架空）");
const uploaded = await timed("3. 旧様式（架空データ）の登録", async () =>
  json<{ document: { documentId: string } }>(
    await call(staff.token, "POST", `${base}/documents?templateId=${SHOGU_R6_TEMPLATE_ID}&title=${title}&jurisdiction=local:131016&synthetic=confirmed`, { bytes: r6Filled }),
    201,
    "upload",
  ),
);
const { updates } = await json<{ updates: UpdateSummaryView[] }>(await call(auditor.token, "GET", `${base}/updates`), 200, "updates");
const update = updates.find((u) => u.updateId === SHOGU_R8_UPDATE_ID);
check("画面1：改定情報と対応が必要な書類", !!update && update.documents.some((d) => d.documentId === uploaded.document.documentId && d.state === "not_started"), update ? `${update.title}／適用開始日 ${update.effectiveAt}／公表日 ${update.publishedAt}` : "改定情報なし");

// ── 4. migration proposal ───────────────────────────────────────────

let view = await timed("4. 移行案（変更箇所）の作成", async () =>
  json<PatchSetView>(
    await call(staff.token, "POST", `${base}/patch-sets`, { json: { updateId: SHOGU_R8_UPDATE_ID, sourceDocumentId: uploaded.document.documentId, serviceType: SHOGU_R8_SERVICE } }),
    201,
    "start migration",
  ),
);
const proposed = { ...view.counts };
const items0 = view.items.map((i) => ({ fieldId: i.patch.targetField.fieldId, label: i.patch.targetField.label, status: i.patch.status, policy: i.patch.carryPolicy }));
check(
  "画面2：変わったところだけを表示",
  view.items.length === SHOGU_R8_TEMPLATE.fields.length && view.formChanges.otherServiceCount > 0,
  `入力欄 ${view.items.length} 項目（転記案 ${proposed.PATCH_PROPOSED}・確認/入力が必要 ${proposed.REVIEW_REQUIRED + proposed.DETECTED + proposed.MAPPED}）／様式の変更 ${diffs.length} 件のうち表示 ${view.formChanges.related.length} 件・他サービスのみの変更 ${view.formChanges.otherServiceCount} 件は非表示`,
);

// ── 5. preparer input, supervisor approval ──────────────────────────

const decisions: Array<{ fieldId: string; label: string; action: string; actor: string; value?: FieldValue }> = [];
await timed("5. 入力・承認（API 呼び出し分のみ）", async () => {
  for (const item of view.items.filter((i) => i.patch.status === "REVIEW_REQUIRED")) {
    const input = PREPARER_INPUT[item.patch.targetField.fieldId];
    if (!input) continue;
    await json(
      await call(staff.token, "POST", `${base}/patches/${item.patch.patchId}/modify`, { json: { value: input.value, reason: input.reason, expectedUpdatedAt: item.patch.updatedAt } }),
      200,
      `modify ${item.patch.targetField.fieldId}`,
    );
    decisions.push({ fieldId: item.patch.targetField.fieldId, label: item.patch.targetField.label, action: "修正（値を入力）", actor: staff.actorId, value: input.value });
  }
  view = await json<PatchSetView>(await call(manager.token, "GET", `${base}/patch-sets/${view.patchSetId}`), 200, "patch set");
  // The preparer cannot approve (separation of preparation and decision).
  const first = view.items.find((i) => i.patch.status === "PATCH_PROPOSED");
  if (first) check("準備担当は承認できない", (await call(staff.token, "POST", `${base}/patches/${first.patch.patchId}/approve`, { json: { expectedUpdatedAt: first.patch.updatedAt } })).status === 403, "HTTP 403");
  for (const item of view.items.filter((i) => i.patch.status === "PATCH_PROPOSED")) {
    await json(await call(manager.token, "POST", `${base}/patches/${item.patch.patchId}/approve`, { json: { expectedUpdatedAt: item.patch.updatedAt } }), 200, `approve ${item.patch.targetField.fieldId}`);
    decisions.push({ fieldId: item.patch.targetField.fieldId, label: item.patch.targetField.label, action: "承認", actor: manager.actorId });
  }
});

// ── 6. apply ────────────────────────────────────────────────────────

const applied = await timed("6. 書類への反映（新しい版の作成）", async () =>
  json<{ version: number; applied: number; skipped: unknown[] }>(await call(manager.token, "POST", `${base}/patch-sets/${view.patchSetId}/apply`, { json: {} }), 200, "apply"),
);
view = await json<PatchSetView>(await call(auditor.token, "GET", `${base}/patch-sets/${view.patchSetId}`), 200, "patch set");
const unresolved = view.items.filter((i) => !["APPLIED", "REJECTED"].includes(i.patch.status)).map((i) => `${i.patch.targetField.label}（${i.statusLabel}）`);
check("承認した項目だけを反映", applied.applied === view.counts.APPLIED && applied.skipped.length === 0, `第${applied.version}版・${applied.applied} 項目を反映／未完了 ${unresolved.length} 項目${unresolved.length ? `：${unresolved.join("、")}` : ""}`);

// ── 7. exports ──────────────────────────────────────────────────────

const download = async (path: string, file: string) => {
  const res = await call(auditor.token, "GET", path);
  if (res.status !== 200) throw new Error(`${path}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  writeFileSync(join(outDir, file), bytes);
  return bytes;
};
const output = await timed("7. 出力（Excel・変更履歴・証跡）", async () => {
  const xlsx = await download(`${base}/documents/${view.targetDocument.documentId}/versions/current/file`, "output_shogu-plan-r8_updated.xlsx");
  await download(`${base}/patch-sets/${view.patchSetId}/exports/history.csv`, "history.csv");
  await download(`${base}/patch-sets/${view.patchSetId}/exports/history.json`, "history.json");
  await download(`${base}/patch-sets/${view.patchSetId}/exports/evidence.json`, "evidence.json");
  return xlsx;
});
writeFileSync(join(outDir, "official_shogu-plan-r8_blank.xlsx"), r8);

// ── 8. verification ─────────────────────────────────────────────────

const changed = xlsxAdapter.changedLocations(r8, output);
const allowed = new Set(SHOGU_R8_TEMPLATE.fields.flatMap((f) => editLocations(f)));
const outside = changed.values.filter((loc) => !allowed.has(loc));
check(
  "入力欄以外は変わっていない（公式様式との比較）",
  outside.length === 0 && changed.formulas.length + changed.styles.length + changed.otherParts.length === 0,
  `値が変わったセル ${changed.values.length}（入力欄外 ${outside.length}）・数式 ${changed.formulas.length}・書式 ${changed.styles.length}・その他の部品 ${changed.otherParts.length}`,
);
const doc = xlsxAdapter.open(output);
const mismatches: string[] = [];
for (const item of view.items.filter((i) => i.patch.status === "APPLIED")) {
  const field = SHOGU_R8_TEMPLATE.fields.find((f) => f.fieldId === item.patch.targetField.fieldId)!;
  const actual = doc.read(field);
  if (String(actual) !== String(item.patch.afterValue)) mismatches.push(`${field.label}: ${String(actual)} ≠ ${String(item.patch.afterValue)}`);
}
check("反映した値の読み戻し", mismatches.length === 0, mismatches.length ? mismatches.join(" / ") : `${view.counts.APPLIED} 項目一致`);
const carried = Object.entries(FICTIONAL_R6_VALUES).filter(([id]) => view.items.some((i) => i.patch.targetField.fieldId === id && i.patch.carryPolicy === "carry" && i.patch.status === "APPLIED"));
check("旧様式の記入内容の転記", carried.length > 0, `${carried.length} 項目を旧様式から転記`);
const evidence = JSON.parse(readFileSync(join(outDir, "evidence.json"), "utf8")) as {
  chainVerification: { tenant: { ok: boolean; checked?: number }; platform: { ok: boolean; checked?: number } };
  events: { tenant: Array<{ type: string }>; platform: Array<{ type: string }> };
};
check(
  "証跡のハッシュチェーン",
  evidence.chainVerification.tenant.ok && evidence.chainVerification.platform.ok,
  `事業所側 ${evidence.events.tenant.length} 件・共通側 ${evidence.events.platform.length} 件（反映 ${evidence.events.tenant.filter((e) => e.type === "patch_applied").length} 件）`,
);
const csv = readFileSync(join(outDir, "history.csv"));
check("変更履歴 CSV", csv[0] === 0xef && csv[1] === 0xbb && csv[2] === 0xbf, `BOM 付き UTF-8・${csv.toString("utf8").split("\r\n").filter(Boolean).length - 1} 行`);
const noticeRes = await call(auditor.token, "GET", `${base}/sources/${encodeURIComponent(installed.revisions.notice)}/original`);
const noticeBytes = new Uint8Array(await noticeRes.arrayBuffer());
const noticeRevision = await store.getRevision(installed.revisions.notice);
check("根拠資料（通知 PDF）の原本取得", noticeRes.status === 200 && sha256Hex(noticeBytes) === noticeRevision?.contentHash, `SHA-256 ${noticeRevision?.contentHash.slice(0, 16)}… と一致`);

// LibreOffice: the workbook opens; formulas on other sheets pick up the inputs.
let libreOffice: Record<string, unknown> = { status: "skipped" };
const soffice = ["/usr/bin/soffice", "/usr/bin/libreoffice", "/Applications/LibreOffice.app/Contents/MacOS/soffice"].find((p) => existsSync(p));
if (!flag("--no-libreoffice") && soffice) {
  const loDir = join(outDir, "libreoffice");
  rmSync(loDir, { recursive: true, force: true });
  mkdirSync(loDir, { recursive: true });
  const filter = "csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1";
  const convert = (file: string) =>
    execFileSync(soffice, [`-env:UserInstallation=file://${join(loDir, "profile")}`, "--headless", "--convert-to", filter, "--outdir", loDir, file], {
      env: { ...process.env, LANG: "C.UTF-8" },
      stdio: "pipe",
      timeout: 180_000,
    });
  const t0 = performance.now();
  convert(join(outDir, "output_shogu-plan-r8_updated.xlsx"));
  convert(join(outDir, "official_shogu-plan-r8_blank.xlsx"));
  timings.push({ step: "8. LibreOffice での再計算（検証用）", ms: Math.round(performance.now() - t0) });
  const sheetCsv = (prefix: string, sheet: string) => parseCsv(readFileSync(join(loDir, `${prefix}-${sheet}.csv`), "utf8"));
  const cell = (rows: string[][], ref: string) => {
    const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
    let col = 0;
    for (const ch of m[1]!) col = col * 26 + ch.charCodeAt(0) - 64;
    return rows[Number(m[2]) - 1]?.[col - 1] ?? "";
  };
  const value = (id: string) => String(doc.read(SHOGU_R8_TEMPLATE.fields.find((f) => f.fieldId === id)!));
  const s21 = sheetCsv("output_shogu-plan-r8_updated", "別紙様式2-1 （総括表）");
  const s22 = sheetCsv("output_shogu-plan-r8_updated", "別紙様式2-2（個票（４、５月））");
  const s23 = sheetCsv("output_shogu-plan-r8_updated", "別紙様式2-3（個票（６月以降））");
  const dependents = [
    { ref: "別紙様式2-1 （総括表）!AF1", expected: value("submit_to"), actual: cell(s21, "AF1") },
    { ref: "別紙様式2-1 （総括表）!H6", expected: value("corp_name"), actual: cell(s21, "H6") },
    { ref: "別紙様式2-1 （総括表）!Z12", expected: value("email"), actual: cell(s21, "Z12") },
    { ref: "別紙様式2-2（個票（４、５月））!D3", expected: value("corp_name"), actual: cell(s22, "D3") },
    { ref: "別紙様式2-2（個票（４、５月））!B12", expected: value("fac_no"), actual: cell(s22, "B12") },
    { ref: "別紙様式2-3（個票（６月以降））!B12", expected: value("fac_no"), actual: cell(s23, "B12") },
  ];
  const wrong = dependents.filter((d) => d.actual !== d.expected);
  check("LibreOffice：他シートの数式が入力値で再計算される", wrong.length === 0, wrong.length ? wrong.map((d) => `${d.ref}=${d.actual}（期待 ${d.expected}）`).join(" / ") : `${dependents.length} セル一致`);
  const errorCounts = (prefix: string) =>
    readdirSync(loDir)
      .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".csv"))
      .reduce((n, f) => n + (readFileSync(join(loDir, f), "utf8").match(/Err:\d+|#REF!|#NAME\?|#VALUE!/g)?.length ?? 0), 0);
  const errorsOut = errorCounts("output_shogu-plan-r8_updated");
  const errorsBlank = errorCounts("official_shogu-plan-r8_blank");
  check("LibreOffice：エラー表示のセルが公式様式（未記入）と同数", errorsOut === errorsBlank, `更新後 ${errorsOut} 件・公式様式 ${errorsBlank} 件（LibreOffice は「【参考】数式用」を引用符なしで参照する数式を Err:501 にする。Excel での確認は残存課題）`);
  libreOffice = { status: "checked", binary: soffice, dependents, errorCells: { output: errorsOut, officialBlank: errorsBlank } };
}

// ── 9. measurement and report ───────────────────────────────────────

const report = await json<MeasurementKpiView>(await call(auditor.token, "GET", `${base}/measurements/report`), 200, "report");
for (const t of report.report.targets) console.log(`     目標 ${t.label}: ${t.target} → ${t.actual}（${t.status}）`);
const failed = checks.filter((c) => !c.ok);
const result = {
  runId,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  fetchMode,
  tenantId,
  useCase: { updateId: SHOGU_R8_UPDATE_ID, title: update?.title ?? null, service: SHOGU_R8_SERVICE, publishedAt: update?.publishedAt ?? null, effectiveAt: update?.effectiveAt ?? null },
  sources: outcomes.map((o) => ({ sourceId: o.sourceId, status: o.status, provenance: o.provenance, contentHash: o.contentHash, url: o.url, error: o.error })),
  revisions: { r6: installed.revisions.r6, r8: installed.revisions.r8, notice: installed.revisions.notice, r6Hash: sha256Hex(r6), r8Hash: sha256Hex(r8) },
  diffs: { total: diffs.length, byKind: diffKinds, requiringHumanReview: diffs.filter((d) => d.requiresHumanReview).length },
  mappingReview,
  proposal: { fields: items0.length, counts: proposed, items: items0 },
  decisions,
  apply: applied,
  unresolved,
  output: { file: "output_shogu-plan-r8_updated.xlsx", sha256: sha256Hex(output), changedCells: changed.values },
  libreOffice,
  measurement: report,
  systemTimingsMs: timings,
  checks,
  passed: failed.length === 0,
  notes: [
    "全データは架空の事業所データと公式資料のみ。実在の利用者・職員の情報は使用していない。",
    "対応関係（旧様式→新様式）は確認画面と同じ API で確認したが、確認者は架空の監修者ペルソナ。実在の確認者による確認は未実施。",
    "処理時間はシステムの処理時間であり、人の作業時間の削減効果ではない（総作業時間は未計測）。",
  ],
};
writeFileSync(join(outDir, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
writeFileSync(join(outDir, "report.md"), renderMarkdown(result));
console.log(`\n${failed.length === 0 ? "E2E 成功" : `E2E 失敗（${failed.length} 件）`}：${outDir}`);
process.exitCode = failed.length === 0 ? 0 : 1;

// ── helpers ─────────────────────────────────────────────────────────

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function renderMarkdown(r: typeof result): string {
  const lines = [
    `# REGULATORY PATCH E2E 実行記録 ${r.runId}`,
    "",
    `- 実行：${r.startedAt} 〜 ${r.finishedAt}（資料取得：${{ live: "公式サイトから取得", offline_fixtures: "記録済みの公式資料", registry_only: "取得済みの資料" }[r.fetchMode]}）`,
    `- 改定：${r.useCase.title}／サービス：${r.useCase.service}／公表日 ${r.useCase.publishedAt}／適用開始日 ${r.useCase.effectiveAt}`,
    `- 公式様式 SHA-256：令和６年度 \`${r.revisions.r6Hash}\`／令和８年度 \`${r.revisions.r8Hash}\``,
    `- 様式の変更：${r.diffs.total} 件（${Object.entries(r.diffs.byKind).map(([k, n]) => `${k} ${n}`).join("・")}）、人の確認が必要 ${r.diffs.requiringHumanReview} 件`,
    `- 移行案：入力欄 ${r.proposal.fields} 項目（転記案 ${r.proposal.counts.PATCH_PROPOSED}・確認/入力が必要 ${r.proposal.counts.REVIEW_REQUIRED + r.proposal.counts.DETECTED + r.proposal.counts.MAPPED}）`,
    `- 反映：第${r.apply.version}版・${r.apply.applied} 項目／未完了 ${r.unresolved.length} 項目`,
    "",
    "## 検証結果",
    "",
    "| 結果 | 確認 | 内容 |",
    "|---|---|---|",
    ...r.checks.map((c) => `| ${c.ok ? "OK" : "**NG**"} | ${c.name} | ${c.detail.replace(/\|/g, "／")} |`),
    "",
    "## 検証指標（記録された計測のみ）",
    "",
    "| 指標 | 目標 | 実測 | 状態 |",
    "|---|---|---|---|",
    ...r.measurement.report.targets.map((t) => `| ${t.label} | ${t.target} | ${t.actual} | ${{ met: "達成", not_met: "未達", not_measured: "未計測" }[t.status]} |`),
    "",
    `Recall の分母：${r.measurement.recallBasis}`,
    "",
    "## システムの処理時間（人の作業時間ではありません）",
    "",
    "| 工程 | ミリ秒 |",
    "|---|---|",
    ...r.systemTimingsMs.map((t) => `| ${t.step} | ${t.ms} |`),
    "",
    "## 注意",
    "",
    ...r.notes.map((n) => `- ${n}`),
    "",
  ];
  return lines.join("\n");
}
