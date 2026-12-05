import { isAllowedSourceUrl } from "../security/url-policy.ts";
import type { SourceType } from "../types.ts";
import type { FetchedResource, PoliteFetcher } from "./fetcher.ts";

/**
 * 厚生労働省 Source Adapter. MHLW publishes no API for these materials, so the
 * adapter reads the official listing pages and the files they link to.
 * Page text is untrusted data: it is only used to find links and titles, never
 * as instructions.
 */
export interface OfficialLink {
  url: string;
  text: string;
  heading: string | null;
}

const MAX_HTML_CHARS = 4 * 1024 * 1024;

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]{1,7});/g, (_, d: string) => safeCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function safeCodePoint(code: number): string {
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/** Links on an official page that point to allowlisted official URLs, with their nearest heading. */
export function extractOfficialLinks(html: string, pageUrl: string): OfficialLink[] {
  const text = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  const out: OfficialLink[] = [];
  const seen = new Set<string>();
  const token = /<(h[23])\b[^>]*>([\s\S]*?)<\/\1>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let heading: string | null = null;
  for (const m of text.matchAll(token)) {
    if (m[1]) {
      heading = stripTags(m[2] ?? "") || heading;
      continue;
    }
    const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)')/i.exec(m[3] ?? "");
    const raw = href?.[2] ?? href?.[3];
    if (!raw || raw.startsWith("#") || /^(javascript|mailto|data):/i.test(raw)) continue;
    let url: string;
    try {
      url = new URL(decodeEntities(raw), pageUrl).href.replace(/#.*$/, "");
    } catch {
      continue;
    }
    if (!isAllowedSourceUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, text: stripTags(m[4] ?? ""), heading });
  }
  return out;
}

/** Document kind from its official title. Legal weight follows from the kind, never from wording strength. */
export function classifyMhlwDocument(title: string, url: string): SourceType {
  const t = title.normalize("NFKC");
  if (/新旧対照/.test(t)) return "comparison_table";
  if (/Q\s*&\s*A|Q＆A|ＱＡ|問答/i.test(t)) return "qa";
  if (/記入例/.test(t)) return "form_example";
  if (/チェックリスト/.test(t)) return "checklist";
  if (/告示/.test(t)) return "public_notice";
  if (/省令/.test(t)) return "ministerial_ordinance";
  if (/事務連絡/.test(t)) return "office_memo";
  if (/様式|届出書|計画書|報告書/.test(t) || /\.(xlsx?|docx?)$/i.test(url)) return "official_form";
  if (/について|通知|老発|老高発|老老発|老認発/.test(t)) return "notice";
  if (/\.html?$/i.test(url)) return "index_page";
  return "reference";
}

export class MhlwSourceAdapter {
  private readonly fetcher: PoliteFetcher;

  constructor(fetcher: PoliteFetcher) {
    this.fetcher = fetcher;
  }

  async listPage(pageUrl: string): Promise<{ resource: FetchedResource; links: OfficialLink[] }> {
    const resource = await this.fetcher.get({ url: pageUrl, accept: ["text/html"], maxBytes: MAX_HTML_CHARS });
    const html = new TextDecoder("utf-8").decode(resource.bytes);
    return { resource, links: extractOfficialLinks(html, resource.url) };
  }

  fetchDocument(url: string): Promise<FetchedResource> {
    return this.fetcher.get({ url, maxBytes: 30 * 1024 * 1024 });
  }
}
