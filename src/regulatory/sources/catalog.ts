import type { SourceDefinition } from "../registry/source-registry.ts";

/**
 * Code-defined catalog of official sources for the MVP use case.
 *
 * Every URL here was confirmed on the official site on 2026-12-05 (see
 * docs/regulatory/00-codebase-audit.md §5). Dates are copied from the official
 * material with a locator; anything not stated by the source is left null.
 */
export interface FileRetrieval {
  url: string;
  /** Official page that links to the file (provenance check at fetch time). */
  linkedFrom: string;
  label: string;
}

export type CatalogSource =
  | (SourceDefinition & {
      kind: "mhlw_page";
    })
  | (SourceDefinition & {
      kind: "mhlw_file";
      /** Oldest first; each different hash becomes a new revision superseding the previous. */
      retrievals: FileRetrieval[];
      promulgatedAt?: string | null;
      effectiveAt?: string | null;
      effectiveAtLocator?: string | null;
    })
  | (SourceDefinition & {
      kind: "egov_law";
      lawId: string;
      revisionIds: string[];
    });

export const PAGES = {
  r8Kaitei: "https://www.mhlw.go.jp/stf/seisakunitsuite/bunya/0000188411_00073.html",
  r6Kaitei: "https://www.mhlw.go.jp/stf/newpage_38790.html",
  shoguApply: "https://www.mhlw.go.jp/shogu-kaizen/apply.html",
} as const;

export function egovViewerUrl(lawId: string, revisionId?: string | null): string {
  const suffix = revisionId ? `/${revisionId.slice(lawId.length + 1)}` : "";
  return `https://laws.e-gov.go.jp/law/${lawId}${suffix}`;
}

const MHLW = "厚生労働省";
const KAIGO_SERVICES = ["訪問介護"];

export const SOURCE_CATALOG: CatalogSource[] = [
  {
    kind: "mhlw_page",
    sourceId: "mhlw:page:r8-kaitei",
    sourceType: "index_page",
    sourceUrl: PAGES.r8Kaitei,
    documentTitle: "令和８年度介護報酬改定について",
    issuingAuthority: MHLW,
  },
  {
    kind: "mhlw_page",
    sourceId: "mhlw:page:r6-kaitei",
    sourceType: "index_page",
    sourceUrl: PAGES.r6Kaitei,
    documentTitle: "令和６年度介護報酬改定について",
    issuingAuthority: MHLW,
  },
  {
    kind: "mhlw_page",
    sourceId: "mhlw:page:shogu-apply",
    sourceType: "index_page",
    sourceUrl: PAGES.shoguApply,
    documentTitle: "介護職員等処遇改善加算 加算の申請方法・申請様式",
    issuingAuthority: MHLW,
  },
  {
    kind: "mhlw_file",
    sourceId: "mhlw:shogu:notice-r8",
    sourceType: "notice",
    sourceUrl: "https://www.mhlw.go.jp/content/12404000/001675724.pdf",
    documentTitle: "介護職員等処遇改善加算に関する基本的考え方並びに事務処理手順及び様式例の提示について（令和８年度分）",
    issuingAuthority: "厚生労働省老健局長",
    documentNumber: "老発0313第６号",
    serviceTypes: KAIGO_SERVICES,
    retrievals: [{ url: "https://www.mhlw.go.jp/content/12404000/001675724.pdf", linkedFrom: PAGES.r8Kaitei, label: "通知（令和８年３月13日）" }],
    promulgatedAt: "2026-03-13",
    effectiveAt: "2026-04-01",
    effectiveAtLocator: "p.2「本通知は、令和８年度の介護職員等処遇改善加算に係る届出から適用する」",
  },
  {
    kind: "mhlw_file",
    sourceId: "mhlw:shogu:qa-r8",
    sourceType: "qa",
    sourceUrl: "https://www.mhlw.go.jp/content/12404000/001675711.pdf",
    documentTitle: "令和８年度介護職員等処遇改善加算に関するＱ＆Ａ（第１版）",
    issuingAuthority: MHLW,
    serviceTypes: KAIGO_SERVICES,
    retrievals: [{ url: "https://www.mhlw.go.jp/content/12404000/001675711.pdf", linkedFrom: PAGES.r8Kaitei, label: "Q&A 第１版" }],
  },
  {
    kind: "mhlw_file",
    sourceId: "mhlw:shogu:plan-r8",
    sourceType: "official_form",
    sourceUrl: "https://www.mhlw.go.jp/shogu-kaizen/download/13_entry_style2_kasan_plan_v4.xlsx",
    documentTitle: "（別紙様式２）処遇改善計画書（令和８年度）",
    issuingAuthority: MHLW,
    documentNumber: "老発0313第６号 別紙様式２",
    serviceTypes: KAIGO_SERVICES,
    retrievals: [
      { url: "https://www.mhlw.go.jp/content/12404000/001683104.xlsx", linkedFrom: PAGES.r8Kaitei, label: "改定ページ掲載版" },
      { url: "https://www.mhlw.go.jp/shogu-kaizen/download/13_entry_style2_kasan_plan_v4.xlsx", linkedFrom: PAGES.shoguApply, label: "処遇改善ポータル掲載版（v4）" },
    ],
    effectiveAt: "2026-04-01",
    effectiveAtLocator: "老発0313第６号 p.2（令和８年度の届出から適用）",
  },
  {
    kind: "mhlw_file",
    sourceId: "mhlw:shogu:plan-r6",
    sourceType: "official_form",
    sourceUrl: "https://www.mhlw.go.jp/content/12300000/001263866.xlsx",
    documentTitle: "（別紙様式２）処遇改善計画書（令和６年度）",
    issuingAuthority: MHLW,
    serviceTypes: KAIGO_SERVICES,
    retrievals: [{ url: "https://www.mhlw.go.jp/content/12300000/001263866.xlsx", linkedFrom: PAGES.r6Kaitei, label: "令和６年度版" }],
  },
  {
    kind: "mhlw_file",
    sourceId: "mhlw:taisei:forms-r8",
    sourceType: "official_form",
    sourceUrl: "https://www.mhlw.go.jp/content/12404000/001675986.xls",
    documentTitle: "介護給付費算定に係る体制等に関する届出等における留意点について 別紙様式（令和８年度）",
    issuingAuthority: MHLW,
    retrievals: [{ url: "https://www.mhlw.go.jp/content/12404000/001675986.xls", linkedFrom: PAGES.r8Kaitei, label: "別紙様式（.xls）" }],
  },
  {
    kind: "egov_law",
    sourceId: "egov:411M50000100037",
    sourceType: "ministerial_ordinance",
    sourceUrl: egovViewerUrl("411M50000100037"),
    documentTitle: "指定居宅サービス等の事業の人員、設備及び運営に関する基準",
    issuingAuthority: "厚生労働省（e-Gov法令検索）",
    documentNumber: "平成十一年厚生省令第三十七号",
    serviceTypes: [],
    lawId: "411M50000100037",
    revisionIds: ["411M50000100037_20240401_506M60000100016", "411M50000100037_20240601_506M60000100016", "411M50000100037_20250401_506M60000100164"],
  },
];
