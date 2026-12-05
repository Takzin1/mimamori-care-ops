import { xlsxAdapter } from "../documents/formats.ts";
import type { RegulatoryDiffEngine } from "../diff/diff-engine.ts";
import { PLATFORM_TENANT, type EvidenceTrail } from "../evidence/evidence-trail.ts";
import type { MappingEngine } from "../mapping/mapping-engine.ts";
import { SHOGU_R6_TEMPLATE, SHOGU_R6_TEMPLATE_ID, SHOGU_R6_TO_R8_SEEDS, SHOGU_R8_TEMPLATE_ID, SHOGU_REQUIREMENTS, SHOGU_TEMPLATES } from "../mapping/profiles/shogu-plan.ts";
import type { SourceRegistry } from "../registry/source-registry.ts";
import type { RegulatoryStore } from "../store/types.ts";
import type { FieldMapping, FieldValue, RegulatoryUpdate } from "../types.ts";

/**
 * The MVP's single real use case (指示書 §14):
 *
 *   令和８年度 介護職員等処遇改善加算（老発0313第６号, 2026-03-13）により、
 *   処遇改善計画書（別紙様式２）が令和６年度様式から令和８年度様式へ変わった。
 *   対象を訪問介護の架空事業所 1 か所に限定し、令和６年度様式に記入済みの
 *   計画書を令和８年度の公式様式へ移行する。
 *
 * Official files only come from the Source Registry (pinned by hash). The
 * facility data below is fictional — no real user or facility is used.
 */

export const SHOGU_R8_UPDATE_ID = "upd:shogu-plan-r8";
export const SHOGU_R8_SERVICE = "訪問介護";

/** Fictional 訪問介護 事業所 (every name carries 「架空」; numbers are placeholders). */
export const FICTIONAL_R6_VALUES: Readonly<Record<string, FieldValue>> = {
  submit_to: "千代田区",
  corp_kana: "シャカイフクシホウジン ミマモリカイ",
  corp_name: "社会福祉法人 みまもり会（架空）",
  corp_zip_upper: "000",
  corp_zip_lower: "0000",
  corp_addr1: "東京都千代田区架空町一丁目2番3号",
  corp_addr2: "みまもりビル２階（架空）",
  rep_title: "理事長",
  rep_name: "見守 太郎（架空）",
  contact_kana: "ミマモリ ハナコ",
  contact_name: "見守 花子（架空）",
  phone: "000-0000-0000",
  email: "demo@example.invalid",
  fac_no: "1300000001",
  fac_authority: "千代田区",
  fac_pref: "東京都",
  fac_city: "千代田区",
  fac_name: "みまもり訪問介護ステーション（架空）",
  fac_service: "訪問介護",
  fac_total_units: 250000,
  // 250,000 単位 × 新加算Ⅰ 0.245（令和６年度様式の参照表）— fictional.
  fac_kasan_units: 61250,
};

/** Fills a copy of the official R6 form with the fictional data (only the profile's input cells). */
export function buildFictionalR6Document(officialR6: Uint8Array, values: Readonly<Record<string, FieldValue>> = FICTIONAL_R6_VALUES): Uint8Array {
  const edits = SHOGU_R6_TEMPLATE.fields.filter((f) => values[f.fieldId] !== undefined).map((field) => ({ field, value: values[field.fieldId]! }));
  return xlsxAdapter.write(officialR6, edits);
}

export interface UseCaseRevisions {
  r6: string;
  r8: string;
  notice: string;
}

export async function useCaseRevisions(registry: SourceRegistry, store: RegulatoryStore): Promise<UseCaseRevisions> {
  const r6 = await registry.latest("mhlw:shogu:plan-r6");
  const r8 = await registry.latest("mhlw:shogu:plan-r8");
  const notice = await registry.latest("mhlw:shogu:notice-r8");
  if (!r6 || !r8 || !notice) {
    const have = (await store.listSources()).map((s) => s.sourceId).join(", ");
    throw new Error(`公式資料が未取得です（npm run regulatory:fetch を実行してください）。取得済み: ${have || "なし"}`);
  }
  return { r6: r6.revisionId, r8: r8.revisionId, notice: notice.revisionId };
}

/**
 * Registers the update, templates, requirements and the diff, and proposes
 * the R6 → R8 field mappings as `author`. When `verifier` is given (a
 * different person), the proposals are verified — in the demo this is a
 * fictional 監修者 persona; in production, a real reviewer does it in the UI.
 */
export async function installShoguR8UseCase(
  deps: { store: RegulatoryStore; registry: SourceRegistry; diffEngine: RegulatoryDiffEngine; mappings: MappingEngine; evidence: EvidenceTrail },
  actors: { author: string; verifier: string | null },
): Promise<{ update: RegulatoryUpdate; revisions: UseCaseRevisions; mappings: FieldMapping[] }> {
  const revisions = await useCaseRevisions(deps.registry, deps.store);
  for (const template of SHOGU_TEMPLATES) await deps.mappings.installTemplate(template);
  for (const requirement of SHOGU_REQUIREMENTS) await deps.store.putRequirement(requirement);
  const run = await deps.diffEngine.diffRevisions(revisions.r6, revisions.r8, actors.author);

  const update: RegulatoryUpdate = {
    updateId: SHOGU_R8_UPDATE_ID,
    title: "介護職員等処遇改善加算 処遇改善計画書（別紙様式２）の令和８年度様式への変更",
    publishedAt: "2026-03-13",
    publishedAtBasis: "通知の発出日（老発0313第６号 表紙「令和８年３月13日」）",
    effectiveAt: "2026-04-01",
    effectiveAtBasis: "老発0313第６号 p.2「令和８年度の介護職員等処遇改善加算に係る届出から適用」（令和６年度分の通知は令和８年３月31日をもって廃止）",
    serviceTypes: [SHOGU_R8_SERVICE],
    jurisdiction: "national",
    fromRevisionId: revisions.r6,
    toRevisionId: revisions.r8,
    relatedRevisionIds: [revisions.notice],
    affectedTemplateIds: [SHOGU_R6_TEMPLATE_ID],
    summary:
      "処遇改善計画書の様式が令和８年度版に変わりました。基本情報入力シートに「法人番号」と記入漏れの確認欄が追加され、事業所ごとの加算単位数の対象が「処遇改善加算」に変わり、訪問介護の加算率（６月以降）が見直されています。",
  };
  if (!(await deps.store.getUpdate(update.updateId))) {
    await deps.store.putUpdate(update);
    await deps.evidence.record(PLATFORM_TENANT, "update_registered", actors.author, update.updateId, {
      fromRevisionId: update.fromRevisionId,
      toRevisionId: update.toRevisionId,
      relatedRevisionIds: update.relatedRevisionIds,
      diffCount: run.diffs.length,
    });
  }

  const mappings: FieldMapping[] = [];
  for (const seed of SHOGU_R6_TO_R8_SEEDS) {
    let mapping = await deps.mappings.propose(
      {
        documentTemplateId: SHOGU_R8_TEMPLATE_ID,
        fieldId: seed.fieldId,
        fromTemplateId: seed.fromFieldId ? SHOGU_R6_TEMPLATE_ID : null,
        fromFieldId: seed.fromFieldId,
        carryPolicy: seed.carryPolicy,
        requirementId: seed.requirementId,
        rationale: seed.rationale,
      },
      actors.author,
    );
    if (actors.verifier && mapping.reviewStatus === "candidate") mapping = await deps.mappings.verify(mapping.mappingId, actors.verifier, mapping.mappingVersion);
    mappings.push(mapping);
  }
  return { update, revisions, mappings };
}
