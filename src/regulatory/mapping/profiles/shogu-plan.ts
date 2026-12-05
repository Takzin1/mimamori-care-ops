import type { CarryPolicy, DocumentTemplate, FieldDefinition, RegulatoryRequirement } from "../../types.ts";

/**
 * Template profiles for 別紙様式２（処遇改善計画書）基本情報入力シート,
 * R6 (001263866.xlsx) and R8 (001683104.xlsx / portal v4, identical content).
 *
 * Every field is anchored to label cells of the official file; the profile is
 * only usable against an official revision whose labels still match
 * (verifyTemplate). Field positions were read from the official files'
 * merged ranges and input rules, not guessed.
 *
 * Scope (MVP): 提出先・法人の基本情報 and the first row of the 事業所 table
 * for one 訪問介護 事業所. Sheets 2-1〜2-3 are filled by the form's own
 * formulas and are never written.
 */

const S = "基本情報入力シート";

function field(fieldId: string, label: string, ref: string, anchors: Array<[string, string]>, extra: Partial<FieldDefinition> = {}): FieldDefinition {
  return {
    fieldId,
    label,
    fieldPath: `${S}!${ref}`,
    valueType: "text",
    anchors: anchors.map(([a, text]) => ({ ref: `${S}!${a}`, text })),
    constraint: {},
    serviceTypes: [],
    note: null,
    ...extra,
  };
}

export const SHOGU_R6_TEMPLATE_ID = "shogu-plan-r6";
export const SHOGU_R8_TEMPLATE_ID = "shogu-plan-r8";

export const SHOGU_R6_TEMPLATE: DocumentTemplate = {
  templateId: SHOGU_R6_TEMPLATE_ID,
  title: "（別紙様式２）処遇改善計画書（令和６年度）基本情報入力シート",
  format: "xlsx",
  sourceId: "mhlw:shogu:plan-r6",
  officialRevisionIds: ["mhlw:shogu:plan-r6@07ab41b8ea57138a"],
  profileVersion: "2026-12-05.1",
  fields: [
    field("submit_to", "提出先", "C33", [["B33", "加算提出先"]]),
    field("corp_kana", "法人名（フリガナ）", "M37", [["B37", "法人名"], ["C37", "フリガナ"]]),
    field("corp_name", "法人名（名称）", "M38", [["C38", "名称"]]),
    field("corp_zip_upper", "法人住所 郵便番号（上3桁）", "M39", [["B39", "法人住所"], ["C39", "〒"]], { cells: ["M39", "N39", "O39"], constraint: { exactLength: 3, pattern: "^[0-9]{3}$" } }),
    field("corp_zip_lower", "法人住所 郵便番号（下4桁）", "Q39", [["P39", "－"]], { cells: ["Q39", "R39", "S39", "T39"], constraint: { exactLength: 4, pattern: "^[0-9]{4}$" } }),
    field("corp_addr1", "法人住所 住所１", "M40", [["C40", "住所１（番地・住居番号まで）"]]),
    field("corp_addr2", "法人住所 住所２", "M41", [["C41", "住所２（建物名等）"]]),
    field("rep_title", "法人代表者 職名", "M42", [["B42", "法人代表者"], ["C42", "職名"]]),
    field("rep_name", "法人代表者 氏名", "M43", [["C43", "氏名"]]),
    field("contact_kana", "書類作成担当者 フリガナ", "M44", [["B44", "書類作成担当者"], ["C44", "フリガナ"]]),
    field("contact_name", "書類作成担当者 氏名", "M45", [["C45", "氏名"]]),
    field("phone", "連絡先 電話番号", "M46", [["B46", "連絡先"], ["C46", "電話番号"]]),
    field("email", "連絡先 E-mail", "M47", [["C47", "E-mail"]]),
    field("fac_no", "事業所1 介護保険事業所番号", "C54", [["C52", "介護保険事業所番号"]], { constraint: { exactLength: 10, pattern: "^[0-9A-Z]{10}$" } }),
    field("fac_authority", "事業所1 指定権者名", "M54", [["M52", "指定権者名"]]),
    field("fac_pref", "事業所1 所在地（都道府県）", "R54", [["R53", "都道府県"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用2!A3:A49" } }),
    field("fac_city", "事業所1 所在地（市区町村）", "W54", [["W53", "市区町村"]]),
    field("fac_name", "事業所1 事業所名", "X54", [["X52", "事業所名"]]),
    field("fac_service", "事業所1 サービス名", "Y54", [["Y52", "サービス名"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用!A5:A27" } }),
    field("fac_total_units", "事業所1 一月あたり介護報酬総単位数", "Z54", [["Z52", "一月あたり介護報酬総単位数[単位]"]], { valueType: "number" }),
    field("fac_kasan_units", "事業所1 一月あたり処遇改善加算、特定加算及びベースアップ等加算単位数", "AA54", [["AA52", "一月あたり処遇改善加算、特定加算及びベースアップ等加算単位数[単位]"]], { valueType: "number" }),
  ],
};

export const SHOGU_R8_TEMPLATE: DocumentTemplate = {
  templateId: SHOGU_R8_TEMPLATE_ID,
  title: "（別紙様式２）処遇改善計画書（令和８年度）基本情報入力シート",
  format: "xlsx",
  sourceId: "mhlw:shogu:plan-r8",
  officialRevisionIds: ["mhlw:shogu:plan-r8@6af5890256558053", "mhlw:shogu:plan-r8@18ce93d969b4e1a2"],
  profileVersion: "2026-12-05.1",
  fields: [
    field("submit_to", "提出先", "C11", [["A11", "提出先"]]),
    field("corp_kana", "法人名（フリガナ）", "L15", [["A15", "法人名"], ["B15", "フリガナ"]]),
    field("corp_name", "法人名（名称）", "L16", [["B16", "名称"]]),
    field("corp_zip_upper", "法人住所 郵便番号（上3桁）", "L17", [["A17", "法人住所"], ["B17", "〒"]], { constraint: { exactLength: 3, pattern: "^[0-9]{3}$" } }),
    field("corp_zip_lower", "法人住所 郵便番号（下4桁）", "Q17", [["P17", "-"]], { constraint: { exactLength: 4, pattern: "^[0-9]{4}$" } }),
    field("corp_addr1", "法人住所 住所１", "L18", [["B18", "住所１（番地・住居番号まで）"]]),
    field("corp_addr2", "法人住所 住所２", "L19", [["B19", "住所２（建物名等）"]]),
    field("rep_title", "法人代表者 職名", "L20", [["A20", "法人代表者"], ["B20", "職名"]]),
    field("rep_name", "法人代表者 氏名", "L21", [["B21", "氏名"]]),
    field("corp_number", "法人番号", "L22", [["A22", "法人番号"]], {
      constraint: { exactLength: 13, pattern: "^[0-9]{13}$" },
      note: "令和８年度様式で追加された項目です。13桁の法人番号を入力してください。",
    }),
    field("contact_kana", "書類作成担当者 フリガナ", "L23", [["A23", "書類作成担当者"], ["B23", "フリガナ"]]),
    field("contact_name", "書類作成担当者 氏名", "L24", [["B24", "氏名"]]),
    field("phone", "連絡先 電話番号", "L25", [["A25", "連絡先"], ["B25", "電話番号"]]),
    field("email", "連絡先 E-mail", "L26", [["B26", "E-mail"]]),
    field("confirm_preventive", "記入漏れ確認：介護予防サービスの事業所", "W33", [["A31", "介護予防や短期利用型サービス含め、記入漏れがないことを確認しました。"], ["A33", "介護予防サービスの事業所数"]], {
      valueType: "enum",
      constraint: { enumRange: "【参考】数式用!AJ3:AJ4" },
      note: "令和８年度様式で追加された確認欄です。記入漏れがないことを担当者が確認してから選択してください。",
    }),
    field("confirm_short", "記入漏れ確認：短期利用型サービスの事業所", "W34", [["A34", "短期利用型サービスの事業所数"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用!AJ3:AJ4" }, note: "令和８年度様式で追加された確認欄です。" }),
    field("confirm_sogo", "記入漏れ確認：総合事業サービスの事業所", "W35", [["A35", "総合事業サービスの事業所数"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用!AJ3:AJ4" }, note: "令和８年度様式で追加された確認欄です。" }),
    field("confirm_other", "記入漏れ確認：その他サービスの事業所", "W36", [["A36", "その他サービスの事業所数"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用!AJ3:AJ4" }, note: "令和８年度様式で追加された確認欄です。" }),
    field("fac_no", "事業所1 介護保険事業所番号", "B40", [["B38", "介護保険事業所番号"]], { constraint: { exactLength: 10, pattern: "^[0-9A-Z]{10}$" } }),
    field("fac_authority", "事業所1 指定権者名", "L40", [["L38", "指定権者名"]]),
    field("fac_pref", "事業所1 所在地（都道府県）", "Q40", [["Q39", "都道府県"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用!T3:T49" } }),
    field("fac_city", "事業所1 所在地（市区町村）", "V40", [["V39", "市区町村"]]),
    field("fac_name", "事業所1 事業所名", "W40", [["W38", "事業所名"]]),
    field("fac_service", "事業所1 サービス名", "Z40", [["Z38", "サービス名"]], { valueType: "enum", constraint: { enumRange: "【参考】数式用!A4:A57" } }),
    field("fac_total_units", "事業所1 一月あたり介護報酬総単位数", "AD40", [["AD38", "一月あたり介護報酬総単位数[単位]"]], {
      valueType: "number",
      note: "前年１月から12月までの総単位数を12で除するなどの方法で、令和８年度の見込みとして推計します（通知 p.22）。",
    }),
    field("fac_kasan_units", "事業所1 一月あたり処遇改善加算の加算単位数", "AE40", [["AE38", "一月あたり処遇改善加算の加算単位数[単位]"]], {
      valueType: "number",
      note: "令和６年度様式の「処遇改善加算、特定加算及びベースアップ等加算単位数」とは対象が異なります（通知 p.22）。",
    }),
  ],
};

export const SHOGU_TEMPLATES = [SHOGU_R6_TEMPLATE, SHOGU_R8_TEMPLATE];

const NOTICE = "mhlw:shogu:notice-r8";

export const SHOGU_REQUIREMENTS: RegulatoryRequirement[] = [
  {
    requirementId: "req:shogu-r8:plan-form",
    sourceId: NOTICE,
    locator: "p.12「⑵ 処遇改善計画書等の作成・提出」",
    summary: "処遇改善計画書を別紙様式２－１から２－３までの様式により作成し、届け出る。",
    serviceTypes: [],
    jurisdiction: "national",
    validFrom: "2026-04-01",
    validTo: null,
  },
  {
    requirementId: "req:shogu-r8:basic-info",
    sourceId: NOTICE,
    locator: "p.22 別紙様式２ 基本情報入力シート（様式例）",
    summary: "基本情報入力シートに提出先・法人の基本情報（法人番号を含む）・対象事業所を記入する。",
    serviceTypes: [],
    jurisdiction: "national",
    validFrom: "2026-04-01",
    validTo: null,
  },
  {
    requirementId: "req:shogu-r8:unit-estimates",
    sourceId: NOTICE,
    locator: "p.22 基本情報入力シート「※「一月あたり介護報酬総単位数[単位]」は…」",
    summary: "一月あたり介護報酬総単位数・処遇改善加算の加算単位数は、前年１月から12月までの実績を12で除するなどの方法で推計して事業所ごとに記載する。",
    serviceTypes: [],
    jurisdiction: "national",
    validFrom: "2026-04-01",
    validTo: null,
  },
  {
    requirementId: "req:shogu-r8:rates",
    sourceId: NOTICE,
    locator: "p.3「２⑴ 処遇改善加算の単位数」（別紙１表１－１、表１－２〜１－５）",
    summary: "加算率は令和８年４・５月は別紙１表１－１、６月以降は表１－２から１－５までによる。",
    serviceTypes: ["訪問介護"],
    jurisdiction: "national",
    validFrom: "2026-04-01",
    validTo: null,
  },
  {
    requirementId: "req:shogu-r8:submit-to",
    sourceId: NOTICE,
    locator: "p.13「各介護サービス事業所等の指定等権者に提出する処遇改善計画書等の記載事項は、「提出先」の項目以外は同一の内容で差し支えない」",
    summary: "計画書は指定権者ごとに提出し、「提出先」以外は同一内容でよい。",
    serviceTypes: [],
    jurisdiction: "national",
    validFrom: "2026-04-01",
    validTo: null,
  },
];

export interface MappingSeed {
  fieldId: string;
  fromFieldId: string | null;
  carryPolicy: CarryPolicy;
  requirementId: string;
  rationale: string;
}

/** R6 → R8 field correspondence (proposed by the profile author; a different person must verify). */
export const SHOGU_R6_TO_R8_SEEDS: MappingSeed[] = [
  ...(
    [
      ["submit_to", "提出先（指定権者）の名称。様式上の名称が「加算提出先」から「提出先」に変わったが、記入する内容は同じ。"],
      ["corp_kana", "法人名のフリガナ。記入内容は同じ。"],
      ["corp_name", "法人名。記入内容は同じ。"],
      ["corp_zip_upper", "郵便番号の上3桁。旧様式は1桁ずつのセル、新様式は3桁を1つの欄に入力する。"],
      ["corp_zip_lower", "郵便番号の下4桁。旧様式は1桁ずつのセル、新様式は4桁を1つの欄に入力する。"],
      ["corp_addr1", "法人住所（番地まで）。記入内容は同じ。"],
      ["corp_addr2", "法人住所（建物名等）。記入内容は同じ。"],
      ["rep_title", "法人代表者の職名。記入内容は同じ。"],
      ["rep_name", "法人代表者の氏名。記入内容は同じ。"],
      ["contact_kana", "書類作成担当者のフリガナ。記入内容は同じ。"],
      ["contact_name", "書類作成担当者の氏名。記入内容は同じ。"],
      ["phone", "連絡先電話番号。記入内容は同じ。"],
      ["email", "連絡先メールアドレス。記入内容は同じ。"],
      ["fac_no", "介護保険事業所番号（10桁）。記入内容は同じ。"],
      ["fac_authority", "指定権者名。記入内容は同じ。"],
      ["fac_pref", "事業所所在地の都道府県。選択肢の参照先は変わったが、値は同じ都道府県名。"],
      ["fac_city", "事業所所在地の市区町村。記入内容は同じ。"],
      ["fac_name", "事業所名。記入内容は同じ。"],
    ] as const
  ).map(([fieldId, rationale]) => ({ fieldId, fromFieldId: fieldId, carryPolicy: "carry" as const, requirementId: "req:shogu-r8:basic-info", rationale })),
  {
    fieldId: "fac_service",
    fromFieldId: "fac_service",
    carryPolicy: "review",
    requirementId: "req:shogu-r8:basic-info",
    rationale: "サービス名の選択肢が令和８年度様式で見直された（参照表の範囲が変更）。旧様式の値が新しい選択肢にあるか確認して選ぶ。",
  },
  {
    fieldId: "fac_total_units",
    fromFieldId: "fac_total_units",
    carryPolicy: "manual_entry",
    requirementId: "req:shogu-r8:unit-estimates",
    rationale: "年度ごとの見込み値。前年１月から12月までの実績から推計し直す（旧様式の値は参考表示のみ）。",
  },
  {
    fieldId: "fac_kasan_units",
    fromFieldId: "fac_kasan_units",
    carryPolicy: "manual_entry",
    requirementId: "req:shogu-r8:unit-estimates",
    rationale: "旧様式は「処遇改善加算、特定加算及びベースアップ等加算」の合計、新様式は「処遇改善加算」の加算単位数で、対象が異なる。新しい加算率（別紙１表１）に基づき推計し直す。",
  },
  {
    fieldId: "corp_number",
    fromFieldId: null,
    carryPolicy: "manual_entry",
    requirementId: "req:shogu-r8:basic-info",
    rationale: "令和８年度様式で追加された項目（法人番号、13桁）。旧様式に対応する欄はない。",
  },
  ...(["confirm_preventive", "confirm_short", "confirm_sogo", "confirm_other"] as const).map((fieldId) => ({
    fieldId,
    fromFieldId: null,
    carryPolicy: "manual_entry" as const,
    requirementId: "req:shogu-r8:basic-info",
    rationale: "令和８年度様式で追加された記入漏れ確認欄。担当者が事業所の記入漏れがないことを確かめてから選択する。",
  })),
];
