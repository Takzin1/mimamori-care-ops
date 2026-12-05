import type { ProvisionKind, ProvisionNode } from "../types.ts";
import { childElements, firstChild, localName, textContent, type XmlElement } from "./xml.ts";

/**
 * e-Gov 法令標準XML → flat list of provision nodes
 * (編/章/節/款/目 → 条 → 項 → 号 → 号の細分, 附則, 別表).
 *
 * Keys follow the law's own numbering (`Num` attributes), which is unique
 * within the main provision and within each 附則, so the same key in two
 * revisions denotes "the same numbered provision". Chapter membership is
 * carried in `headingPath`, not in the key, so a provision that moves to
 * another chapter keeps its key and is reported as a MOVE.
 */

const CONTAINERS: Record<string, { kind: ProvisionKind; title: string; seg: string }> = {
  Part: { kind: "part", title: "PartTitle", seg: "part" },
  Chapter: { kind: "chapter", title: "ChapterTitle", seg: "ch" },
  Section: { kind: "section", title: "SectionTitle", seg: "sec" },
  Subsection: { kind: "subsection", title: "SubsectionTitle", seg: "subsec" },
  Division: { kind: "division", title: "DivisionTitle", seg: "div" },
};

const APPENDIX = new Set(["AppdxTable", "AppdxNote", "AppdxStyle", "AppdxFormat", "AppdxFig", "Appdx"]);

/** Ruby readings (<Rt>) are presentation, not text. */
const SKIP_TEXT = new Set(["Rt"]);

const KANJI_DIGITS = ["〇", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** 1..9999 → 漢数字 (as used in article labels). */
export function toKanjiNumber(value: number): string {
  if (!Number.isInteger(value) || value <= 0 || value >= 10000) return String(value);
  const units: [number, string][] = [
    [1000, "千"],
    [100, "百"],
    [10, "十"],
  ];
  let rest = value;
  let out = "";
  for (const [unit, label] of units) {
    const digit = Math.floor(rest / unit);
    if (digit > 0) out += (digit === 1 ? "" : KANJI_DIGITS[digit]) + label;
    rest %= unit;
  }
  if (rest > 0) out += KANJI_DIGITS[rest];
  return out;
}

/** `5_2` → `五の二` (Num attribute to the official reading). */
export function numLabel(num: string | null): string {
  if (!num) return "";
  return num
    .split("_")
    .map((part) => (/^\d+$/.test(part) ? toKanjiNumber(Number(part)) : part))
    .join("の");
}

function text(element: XmlElement | null): string {
  return element ? textContent(element, SKIP_TEXT).trim() : "";
}

/** Sentence text of a paragraph / item, including inline lists and tables. */
function bodyText(element: XmlElement, sentenceName: string): string {
  const parts: string[] = [];
  const sentence = firstChild(element, sentenceName);
  if (sentence) parts.push(text(sentence));
  for (const child of childElements(element)) {
    const name = localName(child.name);
    if (name === "List") parts.push(...childElements(child, "ListSentence").map((s) => text(s)));
    if (name === "TableStruct") parts.push(tableText(child));
    if (name === "FigStruct" || name === "StyleStruct") parts.push(`［${name === "FigStruct" ? "図" : "様式"}］`);
  }
  return parts.filter(Boolean).join("\n");
}

function tableText(element: XmlElement): string {
  const rows: string[] = [];
  const visit = (el: XmlElement) => {
    for (const child of childElements(el)) {
      if (localName(child.name) === "TableRow") {
        rows.push(childElements(child, "TableColumn").map((c) => text(c)).join(" | "));
      } else {
        visit(child);
      }
    }
  };
  visit(element);
  return rows.join("\n");
}

interface WalkContext {
  prefix: string;
  /** Key of the enclosing 編/章/節 (section numbers restart per chapter). */
  containerKey?: string;
  labelPrefix: string;
  headingPath: string[];
  parentKey: string | null;
}

export function parseLawProvisions(law: XmlElement): ProvisionNode[] {
  const nodes: ProvisionNode[] = [];
  let order = 0;
  const push = (node: Omit<ProvisionNode, "order">) => {
    nodes.push({ ...node, order: order++ });
    return node.key;
  };

  const body = firstChild(law, "LawBody");
  if (!body) return nodes;
  const title = firstChild(body, "LawTitle");
  if (title) {
    push({ key: "title", kind: "law_title", label: "題名", num: null, caption: null, text: text(title), parentKey: null, headingPath: [] });
  }

  const walkSubitems = (element: XmlElement, level: number, ctx: WalkContext) => {
    for (const sub of childElements(element, `Subitem${level}`)) {
      const num = sub.attrs.Num ?? null;
      const titleText = text(firstChild(sub, `Subitem${level}Title`));
      const key = `${ctx.prefix}/sub${level}:${num ?? order}`;
      const label = `${ctx.labelPrefix}${titleText}`;
      push({ key, kind: "subitem", label, num, caption: null, text: bodyText(sub, `Subitem${level}Sentence`), parentKey: ctx.parentKey, headingPath: ctx.headingPath });
      walkSubitems(sub, level + 1, { ...ctx, prefix: key, labelPrefix: label, parentKey: key });
    }
  };

  const walkItems = (element: XmlElement, ctx: WalkContext) => {
    for (const item of childElements(element, "Item")) {
      const num = item.attrs.Num ?? null;
      const key = `${ctx.prefix}/item:${num ?? order}`;
      const label = `${ctx.labelPrefix}第${numLabel(num)}号`;
      push({ key, kind: "item", label, num, caption: null, text: bodyText(item, "ItemSentence"), parentKey: ctx.parentKey, headingPath: ctx.headingPath });
      walkSubitems(item, 1, { ...ctx, prefix: key, labelPrefix: label, parentKey: key });
    }
  };

  const walkParagraphs = (paragraphs: XmlElement[], ctx: WalkContext) => {
    const many = paragraphs.length > 1;
    for (const paragraph of paragraphs) {
      const num = paragraph.attrs.Num ?? null;
      const key = `${ctx.prefix}/para:${num ?? order}`;
      const label = many || (num && num !== "1") ? `${ctx.labelPrefix}第${numLabel(num)}項` : ctx.labelPrefix;
      const caption = text(firstChild(paragraph, "ParagraphCaption")) || null;
      push({ key, kind: "paragraph", label, num, caption, text: bodyText(paragraph, "ParagraphSentence"), parentKey: ctx.parentKey, headingPath: ctx.headingPath });
      walkItems(paragraph, { ...ctx, prefix: key, labelPrefix: label, parentKey: key });
    }
  };

  const walkArticle = (article: XmlElement, ctx: WalkContext) => {
    const num = article.attrs.Num ?? null;
    const key = `${ctx.prefix}/art:${num ?? order}`;
    const articleTitle = text(firstChild(article, "ArticleTitle")) || `第${numLabel(num)}条`;
    const label = `${ctx.labelPrefix}${articleTitle}`;
    const caption = text(firstChild(article, "ArticleCaption")) || null;
    // The article node carries its caption; its text lives in paragraphs.
    push({ key, kind: "article", label, num, caption, text: caption ?? "", parentKey: ctx.parentKey, headingPath: ctx.headingPath });
    walkParagraphs(childElements(article, "Paragraph"), { ...ctx, prefix: key, labelPrefix: label, parentKey: key });
  };

  const walkProvision = (element: XmlElement, ctx: WalkContext) => {
    for (const child of childElements(element)) {
      const name = localName(child.name);
      const container = CONTAINERS[name];
      if (container) {
        const num = child.attrs.Num ?? null;
        const heading = text(firstChild(child, container.title));
        const key = `${ctx.containerKey ?? ctx.prefix}/${container.seg}:${num ?? order}`;
        const containerLabel = [...ctx.headingPath, heading].map((h) => h.split(/\s|　/)[0] ?? h).join("");
        push({ key, kind: container.kind, label: containerLabel, num, caption: null, text: heading, parentKey: ctx.parentKey, headingPath: ctx.headingPath });
        // Articles are numbered across the whole provision: keep the article key
        // independent of the container, track the container in the heading path.
        walkProvision(child, { ...ctx, containerKey: key, headingPath: [...ctx.headingPath, heading], parentKey: key });
      } else if (name === "Article") {
        walkArticle(child, ctx);
      } else if (name === "Paragraph") {
        walkParagraphs([child], ctx);
      }
    }
  };

  const main = firstChild(body, "MainProvision");
  if (main) {
    const paragraphsOnly = childElements(main).every((c) => localName(c.name) === "Paragraph");
    if (paragraphsOnly) walkParagraphs(childElements(main, "Paragraph"), { prefix: "main", labelPrefix: "", headingPath: [], parentKey: null });
    else walkProvision(main, { prefix: "main", labelPrefix: "", headingPath: [], parentKey: null });
  }

  for (const suppl of childElements(body, "SupplProvision")) {
    const amend = suppl.attrs.AmendLawNum ?? null;
    const key = `suppl:${amend ?? "original"}`;
    const labelText = text(firstChild(suppl, "SupplProvisionLabel")) || "附則";
    const label = amend ? `${labelText}（${amend}）` : labelText;
    push({ key, kind: "suppl_provision", label, num: amend, caption: null, text: labelText, parentKey: null, headingPath: [label] });
    const ctx: WalkContext = { prefix: key, labelPrefix: label, headingPath: [label], parentKey: key };
    const articles = childElements(suppl, "Article");
    if (articles.length) for (const article of articles) walkArticle(article, ctx);
    else walkParagraphs(childElements(suppl, "Paragraph"), ctx);
    for (const appdx of childElements(suppl).filter((c) => APPENDIX.has(localName(c.name)))) pushAppendix(appdx, ctx);
  }

  function pushAppendix(element: XmlElement, ctx: WalkContext) {
    const name = localName(element.name);
    const titleEl = childElements(element).find((c) => /Title$/.test(localName(c.name)));
    const heading = text(titleEl ?? null) || name;
    const key = `${ctx.prefix}/${name}:${element.attrs.Num ?? heading}`;
    const contents = childElements(element)
      .filter((c) => c !== titleEl && !/RelatedArticleNum$/.test(localName(c.name)))
      .map((c) => (localName(c.name) === "TableStruct" ? tableText(c) : text(c)))
      .filter(Boolean)
      .join("\n");
    push({ key, kind: "appdx_table", label: `${ctx.labelPrefix}${heading}`, num: element.attrs.Num ?? null, caption: heading, text: contents, parentKey: ctx.parentKey, headingPath: [...ctx.headingPath, heading] });
  }

  for (const appdx of childElements(body).filter((c) => APPENDIX.has(localName(c.name)))) {
    pushAppendix(appdx, { prefix: "appdx", labelPrefix: "", headingPath: [], parentKey: null });
  }
  return nodes;
}
