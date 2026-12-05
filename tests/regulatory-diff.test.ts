import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { RegulatoryValidationError } from "../src/regulatory/errors.ts";
import { EvidenceTrail, PLATFORM_TENANT } from "../src/regulatory/evidence/evidence-trail.ts";
import { classifyTextChange, servicesIn, type DiffSide } from "../src/regulatory/diff/common.ts";
import { RegulatoryDiffEngine } from "../src/regulatory/diff/diff-engine.ts";
import { diffWorkbooks, matchSheets } from "../src/regulatory/diff/form-diff.ts";
import { diffLawProvisions } from "../src/regulatory/diff/law-diff.ts";
import { numLabel, parseLawProvisions } from "../src/regulatory/parsers/law-xml.ts";
import { openWorkbook } from "../src/regulatory/parsers/xlsx.ts";
import { parseXml } from "../src/regulatory/parsers/xml.ts";
import { InMemoryBlobStore } from "../src/regulatory/registry/blob-store.ts";
import { SourceRegistry } from "../src/regulatory/registry/source-registry.ts";
import { SOURCE_CATALOG } from "../src/regulatory/sources/catalog.ts";
import { PoliteFetcher } from "../src/regulatory/sources/fetcher.ts";
import { fixtureFetch } from "../src/regulatory/sources/fixture-fetch.ts";
import { ingestCatalog } from "../src/regulatory/sources/ingest.ts";
import { InMemoryRegulatoryStore } from "../src/regulatory/store/in-memory-store.ts";
import type { RegulatoryDiff } from "../src/regulatory/types.ts";
import { buildXlsx } from "./support/xlsx-builder.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/regulatory/official", import.meta.url));

function side(revisionId: string, legalForce: "law" | "procedural_form" = "law"): DiffSide {
  return {
    source: { sourceId: "test:source", sourceType: "ministerial_ordinance", legalForce, sourceUrl: "https://laws.e-gov.go.jp/law/x", documentTitle: "テスト基準", issuingAuthority: "テスト", documentNumber: null, jurisdiction: "national", serviceTypes: [], createdAt: "2026-01-01T00:00:00Z" },
    revision: { revisionId, sourceId: "test:source", supersedesRevisionId: null, retrievedFrom: "https://laws.e-gov.go.jp/api/2/law_data/x", publishedAt: null, promulgatedAt: null, effectiveAt: "2026-06-01", retrievedAt: "2026-01-01T00:00:00Z", contentHash: revisionId.padEnd(64, "0"), byteLength: 1, mediaType: "application/xml", originalFilePath: "x", httpEtag: null, httpLastModified: null, upstreamRevisionId: null, extractionStatus: "extracted", extractionNote: null, sourceVerificationStatus: "official_host_verified" },
  };
}

const summary = (diffs: readonly RegulatoryDiff[]) => diffs.map((d) => `${d.kind} ${d.location.label}`);

// ---------------------------------------------------------------- classification primitives

test("text change classification never guesses: whitespace is no change, width/dash is FORMAT_ONLY", () => {
  assert.equal(classifyTextChange("記録を整備する。", "記録を 整備 する。\n").kind, "NONE");
  assert.equal(classifyTextChange("（記録）ＡＢＣ－１", "(記録)ABC-1").kind, "FORMAT_ONLY");
  assert.equal(classifyTextChange("令和六年四月一日から施行する。", "令和六年六月一日から施行する。").kind, "EFFECTIVE_DATE_CHANGE");
  assert.equal(classifyTextChange("（３）連絡先", "（４）連絡先").kind, "RENUMBER");
  assert.equal(classifyTextChange("第五条　会計", "削除").kind, "DELETE");
  assert.equal(classifyTextChange("二年間保存", "五年間保存").kind, "MODIFY");
  assert.deepEqual(servicesIn(["第七章の二　地域密着型通所介護"]), ["地域密着型通所介護"]);
  assert.deepEqual(servicesIn(["第二章　訪問介護", "第七章　通所介護"]), ["訪問介護", "通所介護"]);
  assert.equal(numLabel("73_2"), "七十三の二");
});

// ---------------------------------------------------------------- law diff (synthetic, every kind)

const para = (num: number, text: string, items = "") => `<Paragraph Num="${num}"><ParagraphNum>${num > 1 ? num : ""}</ParagraphNum><ParagraphSentence><Sentence>${text}</Sentence></ParagraphSentence>${items}</Paragraph>`;
const item = (num: number, text: string) => `<Item Num="${num}"><ItemTitle>${"〇一二三四五"[num]}</ItemTitle><ItemSentence><Sentence>${text}</Sentence></ItemSentence></Item>`;
const article = (num: number, caption: string, paragraphs: string) => `<Article Num="${num}"><ArticleCaption>${caption}</ArticleCaption><ArticleTitle>第${"〇一二三四五六七八九"[num]}条</ArticleTitle>${paragraphs}</Article>`;
const law = (chapters: string, suppl: string) => parseLawProvisions(parseXml(`<Law><LawBody><LawTitle>テスト基準</LawTitle><MainProvision>${chapters}</MainProvision>${suppl}</LawBody></Law>`));
const suppl = (date: string) => `<SupplProvision><SupplProvisionLabel>附　則</SupplProvisionLabel>${para(1, `この基準は、${date}から施行する。`)}</SupplProvision>`;

test("law diff covers ADD, MODIFY, DELETE, MOVE, RENUMBER, FORMAT_ONLY, EFFECTIVE_DATE_CHANGE and UNKNOWN", () => {
  const before = law(
    `<Chapter Num="1"><ChapterTitle>第一章　総則</ChapterTitle>${article(1, "（趣旨）", para(1, "この基準は、訪問介護の運営について定める。"))}</Chapter>` +
      `<Chapter Num="2"><ChapterTitle>第二章　訪問介護</ChapterTitle>` +
      article(2, "（記録）", para(1, "事業者は、次に掲げる記録を整備しなければならない。", item(1, "訪問介護計画") + item(2, "苦情の内容等の記録")) + para(2, "前項の記録は、二年間保存しなければならない。")) +
      article(3, "（掲示）", para(1, "事業者は、運営規程の概要を掲示しなければならない。")) +
      article(4, "（研修）", para(1, "事業者は、研修の機会を確保しなければならない。")) +
      article(6, "（報告）", para(1, "事業者は、次の事項を報告する。", item(1, "事故の状況") + item(2, "市町村への通知に係る記録を整備すること"))) +
      `</Chapter>`,
    suppl("令和六年四月一日"),
  );
  const after = law(
    `<Chapter Num="1"><ChapterTitle>第一章　総則</ChapterTitle>${article(1, "(趣旨)", para(1, "この基準は、 訪問介護の運営について定める。"))}` +
      article(3, "（掲示）", para(1, "事業者は、運営規程の概要を掲示しなければならない。")) +
      `</Chapter><Chapter Num="2"><ChapterTitle>第二章　訪問介護の事業</ChapterTitle>` +
      article(2, "（記録）", para(1, "事業者は、次に掲げる記録を整備しなければならない。", item(1, "訪問介護計画") + item(2, "身体的拘束等の態様及び時間の記録") + item(3, "苦情の内容等の記録")) + para(2, "前項の記録は、五年間保存しなければならない。")) +
      article(4, "（研修）", para(1, "削除")) +
      article(6, "（報告）", para(1, "事業者は、次の事項を報告する。", item(1, "事故の状況") + item(2, "新しく設けた号である") + item(3, "市町村への通知についての記録を整備すること"))) +
      `</Chapter>`,
    suppl("令和六年六月一日"),
  );
  const diffs = diffLawProvisions(before, after, side("r1"), side("r2"));
  assert.deepEqual(summary(diffs).sort(), [
    "ADD 第二条第一項第二号",
    "ADD 第六条第二号",
    "DELETE 第四条",
    "EFFECTIVE_DATE_CHANGE 附　則",
    "FORMAT_ONLY 第一条",
    "MODIFY 第二条第二項",
    "MODIFY 第二章",
    "MOVE 第三条（所属の章・節が変更）",
    "RENUMBER 第二条第一項第二号 → 第二条第一項第三号",
    "UNKNOWN 第六条第二号 → 第六条第三号",
  ]);
  const byKind = (kind: string) => diffs.find((d) => d.kind === kind)!;
  assert.equal(byKind("FORMAT_ONLY").requiresHumanReview, false);
  assert.equal(byKind("RENUMBER").requiresHumanReview, false);
  for (const kind of ["ADD", "MODIFY", "DELETE", "EFFECTIVE_DATE_CHANGE", "UNKNOWN", "MOVE"]) assert.equal(byKind(kind).requiresHumanReview, true, kind);
  assert.deepEqual(byKind("ADD").serviceTypes, ["訪問介護"]);
  assert.match(byKind("EFFECTIVE_DATE_CHANGE").reviewReason!, /附則/);
  assert.equal(byKind("MODIFY").sourceReference.revisionId, "r2");
  assert.equal(diffs.find((d) => d.kind === "MODIFY" && d.location.label === "第二条第二項")!.previousReference!.revisionId, "r1");
  // Identical input → no diff at all.
  assert.deepEqual(diffLawProvisions(before, before, side("r1"), side("r2")), []);
});

// ---------------------------------------------------------------- form diff (synthetic, every kind)

test("form diff covers sheets, labels, moves, formulas, validations and hidden rate tables", () => {
  const before = openWorkbook(
    buildXlsx([
      {
        name: "別紙様式1 計画書",
        cells: { A1: "令和６年度 計画書", A3: "法人名", A4: "所在地", A5: "（３）連絡先", A6: "旧項目（廃止予定）", A7: "加算単位数（処遇改善加算、特定加算及びベア加算）", A8: "ＡＢＣ　サービス", A9: "提出先の名称を入力してください", B10: { f: "A3" } },
        validations: [{ sqref: "L3", type: "textLength", formula1: "10" }],
      },
      { name: "数式用", state: "hidden", cells: { A1: "表１　加算率一覧", B2: "加算Ⅰ", A3: "訪問介護", B3: 0.245, A4: "通所介護", B4: 0.092 } },
      { name: "旧様式", cells: { A1: "廃止された様式" } },
    ]),
  );
  const after = openWorkbook(
    buildXlsx([
      {
        name: "別紙様式1（計画書）",
        cells: { A1: "令和８年度 計画書", A13: "法人名", A14: "所在地", A5: "（４）連絡先", A7: "加算単位数（処遇改善加算）", A8: "ABC サービス", C30: "提出先（指定権者）を入力してください", A20: "法人番号", B10: { f: "A13" } },
        validations: [
          { sqref: "L13", type: "textLength", formula1: "10" },
          { sqref: "L20", type: "textLength", formula1: "13" },
        ],
      },
      { name: "数式用", state: "hidden", cells: { A1: "表１　交付率一覧", B2: "加算Ⅰ", A3: "訪問介護", B3: 0.27, A4: "通所介護", B4: 0.092 } },
      { name: "参考", cells: { A1: "参考資料" } },
    ]),
  );
  const diffs = diffWorkbooks(before, after, side("f1", "procedural_form"), side("f2", "procedural_form"));
  const s = summary(diffs);
  const has = (prefix: string) => assert.ok(s.some((x) => x.startsWith(prefix)), `${prefix}\n${s.join("\n")}`);
  has("MODIFY シート名「別紙様式1 計画書」→「別紙様式1（計画書）」");
  has("EFFECTIVE_DATE_CHANGE 別紙様式1（計画書）：令和８年度 計画書");
  has("MOVE 別紙様式1（計画書）：同じ項目の位置移動（10行下）");
  has("RENUMBER 別紙様式1（計画書）：（４）連絡先");
  has("MODIFY 別紙様式1（計画書）：加算単位数（処遇改善加算）");
  has("FORMAT_ONLY 別紙様式1（計画書）：表記ゆれのみ");
  has("UNKNOWN 別紙様式1（計画書）：提出先（指定権者）を入力してください");
  has("DELETE 別紙様式1 計画書：旧項目（廃止予定）");
  has("ADD 別紙様式1（計画書）：法人番号");
  has("UNKNOWN 別紙様式1（計画書）：数式の変更 1 件");
  has("MOVE 別紙様式1（計画書）：入力規則の位置移動");
  has("ADD 別紙様式1（計画書）：入力規則 L20");
  has("MODIFY 数式用（非表示の参照表）表１　交付率一覧：訪問介護");
  has("DELETE シート「旧様式」");
  has("ADD シート「参考」");
  assert.ok(!s.some((x) => x.includes("通所介護")), "unchanged service rows are not reported");
  const rate = diffs.find((d) => d.location.label.endsWith("：訪問介護"))!;
  assert.deepEqual(rate.serviceTypes, ["訪問介護"]);
  assert.match(rate.beforeText!, /加算Ⅰ：0\.245/);
  assert.match(rate.afterText!, /加算Ⅰ：0\.27/);
  const move = diffs.find((d) => d.kind === "MOVE" && d.count === 2)!;
  assert.equal(move.location.before, "別紙様式1 計画書!A3:A4");
  assert.equal(move.location.after, "別紙様式1（計画書）!A13:A14");
  assert.deepEqual(diffWorkbooks(before, before, side("f1"), side("f2")), []);
});

test("sheet matching uses 様式番号 before similarity", () => {
  assert.deepEqual(matchSheets(["別紙様式2-2（４・５月分）", "【参考】数式用2"], ["別紙様式2-2（個票（４、５月））", "参考"]), [
    ["別紙様式2-2（４・５月分）", "別紙様式2-2（個票（４、５月））"],
    ["【参考】数式用2", null],
    [null, "参考"],
  ]);
});

// ---------------------------------------------------------------- regression on the recorded official materials

async function officialWorld() {
  const store = new InMemoryRegulatoryStore();
  const evidence = new EvidenceTrail(store);
  const blobs = new InMemoryBlobStore();
  const registry = new SourceRegistry({ store, blobs, evidence });
  const fetcher = new PoliteFetcher({ fetchImpl: fixtureFetch(FIXTURES), minIntervalMs: 0, sleep: async () => {} });
  await ingestCatalog({ catalog: SOURCE_CATALOG, fetcher, registry });
  const engine = new RegulatoryDiffEngine({ registry, store, evidence });
  const rev = async (sourceId: string, match: string) => (await store.listRevisions(sourceId)).find((r) => r.retrievedFrom.includes(match))!.revisionId;
  return { store, evidence, registry, engine, blobs, rev };
}

test("official 処遇改善計画書 R6 → R8: the changes a reviewer needs, nothing invented", async () => {
  const { engine, rev, store, evidence } = await officialWorld();
  const r6 = await rev("mhlw:shogu:plan-r6", "001263866");
  const r8 = await rev("mhlw:shogu:plan-r8", "plan_v4");
  const run = await engine.diffRevisions(r6, r8);
  const find = (pred: (d: RegulatoryDiff) => boolean, what: string) => {
    const hit = run.diffs.find(pred);
    assert.ok(hit, what);
    return hit;
  };
  find((d) => d.kind === "ADD" && d.location.after === "基本情報入力シート!A22" && d.afterText === "法人番号", "法人番号 is a new item");
  find((d) => d.kind === "ADD" && d.location.after === "基本情報入力シート!L22:V22" && /文字数（13）/.test(d.afterText!), "法人番号 input is 13 characters");
  const units = find((d) => d.kind === "UNKNOWN" && /特定加算及びベースアップ等加算単位数/.test(d.beforeText ?? "") && /一月あたり処遇改善加算の加算単位数/.test(d.afterText ?? ""), "加算単位数 meaning change is not guessed");
  assert.equal(units.requiresHumanReview, true);
  find((d) => d.kind === "MOVE" && d.count === 11 && d.location.label.includes("22行上・1列左"), "基本情報 block moved");
  const rate = find((d) => d.location.label.endsWith("表１　交付率一覧：訪問介護"), "訪問介護 rate row");
  assert.match(rate.afterText!, /処遇改善加算Ⅰイ：0\.27/);
  assert.match(rate.afterText!, /処遇改善加算Ⅰロ：0\.287/);
  assert.match(rate.beforeText!, /新加算Ⅰ：0\.245/);
  find((d) => d.kind === "DELETE" && d.location.label === "シート「別紙様式2-4（年度内の区分変更がある場合に記入）」", "sheet 2-4 removed");
  assert.equal(run.diffs.filter((d) => d.kind === "FORMAT_ONLY").every((d) => !d.requiresHumanReview), true);
  assert.ok(run.diffs.every((d) => d.sourceReference.revisionId === r8 && d.effectiveAt === "2026-04-01"));
  assert.ok(run.diffs.length < 400, `reviewable volume (${run.diffs.length})`);
  // Stored once, evidenced once, idempotent.
  await engine.diffRevisions(r6, r8);
  assert.equal((await store.listDiffs({ fromRevisionId: r6, toRevisionId: r8 })).length, run.diffs.length);
  assert.equal((await store.listEvidence(PLATFORM_TENANT)).filter((e) => e.type === "diff_detected").length, 1);
  assert.equal((await evidence.verify(PLATFORM_TENANT)).ok, true);
});

test("official R8 form re-published (v1 → portal v4): different bytes, no content change", async () => {
  const { engine, rev, store } = await officialWorld();
  const v1 = await rev("mhlw:shogu:plan-r8", "001683104");
  const v4 = await rev("mhlw:shogu:plan-r8", "plan_v4");
  const [a, b] = [(await store.getRevision(v1))!, (await store.getRevision(v4))!];
  assert.notEqual(a.contentHash, b.contentHash);
  assert.equal(b.supersedesRevisionId, v1);
  const run = await engine.diffRevisions(v1, v4);
  assert.equal(run.diffs.length, 0);
});

test("official e-Gov 居宅サービス基準: 2024-06-01 staged revision and 2025-04-01 revision", async () => {
  const { engine, rev } = await officialWorld();
  const r0401 = await rev("egov:411M50000100037", "20240401");
  const r0601 = await rev("egov:411M50000100037", "20240601");
  const r2504 = await rev("egov:411M50000100037", "20250401");
  const june = await engine.diffRevisions(r0401, r0601);
  const added = june.diffs.find((d) => d.kind === "ADD" && d.location.label === "第六十八条第三号")!;
  assert.deepEqual(added.serviceTypes, ["訪問看護"]);
  assert.match(added.afterText!, /身体的拘束等/);
  assert.ok(june.diffs.some((d) => d.kind === "RENUMBER" && d.location.label === "第六十八条第三号 → 第六十八条第五号"));
  assert.ok(june.diffs.every((d) => !d.serviceTypes.includes("訪問介護")), "訪問介護 provisions did not change on 2024-06-01");
  assert.ok(june.diffs.every((d) => d.effectiveAt === "2024-06-01"));

  const april = await engine.diffRevisions(r0601, r2504);
  const dietitian = april.diffs.find((d) => d.location.label === "第百二十一条第一項第四号")!;
  assert.equal(dietitian.kind, "MODIFY");
  assert.equal(dietitian.beforeText, "栄養士一以上");
  assert.equal(dietitian.afterText, "栄養士又は管理栄養士一以上");
  assert.deepEqual(dietitian.serviceTypes, ["短期入所生活介護"]);
  const suppl = april.diffs.find((d) => d.kind === "ADD" && d.location.label.startsWith("附　則"))!;
  assert.match(suppl.afterText!, /令和七年四月一日から施行する/);
  assert.equal(suppl.requiresHumanReview, true);
});

test("unsupported and corrupt originals are reported, never parsed by guesswork", async () => {
  const { engine, rev, store, registry, blobs } = await officialWorld();
  const xls = await rev("mhlw:taisei:forms-r8", "001675986");
  const r6 = await rev("mhlw:shogu:plan-r6", "001263866");
  await assert.rejects(engine.diffRevisions(xls, r6), (e: unknown) => e instanceof RegulatoryValidationError && /\.xls/.test(e.message));
  // A corrupt stored original is detected by its hash before parsing.
  const r8 = (await store.getRevision(await rev("mhlw:shogu:plan-r8", "plan_v4")))!;
  blobs.corruptForTest(r8.originalFilePath);
  await assert.rejects(engine.diffRevisions(r6, r8.revisionId));
  // A damaged file from the source (bad zip) is marked failed and the original kept.
  await registry.defineSource({ sourceId: "mhlw:test:broken", sourceType: "official_form", sourceUrl: "https://www.mhlw.go.jp/content/broken.xlsx", documentTitle: "破損ファイル", issuingAuthority: "テスト" });
  const broken = await registry.record("mhlw:test:broken", {
    requestedUrl: "https://www.mhlw.go.jp/content/broken.xlsx",
    url: "https://www.mhlw.go.jp/content/broken.xlsx",
    status: 200,
    bytes: new TextEncoder().encode("PK\u0003\u0004 not really a zip"),
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    etag: null,
    lastModified: null,
    retrievedAt: new Date().toISOString(),
    notModified: false,
    attempts: 1,
  });
  await assert.rejects(engine.diffRevisions(r6, broken.revision.revisionId), RegulatoryValidationError);
  const after = (await store.getRevision(broken.revision.revisionId))!;
  assert.equal(after.extractionStatus, "failed");
  assert.equal((await registry.readOriginal(after.revisionId)).byteLength, broken.revision.byteLength);
});
