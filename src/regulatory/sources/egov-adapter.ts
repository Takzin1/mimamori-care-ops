import { RegulatoryValidationError, SourceFetchError } from "../errors.ts";
import { firstChild, parseXml, textContent, type XmlElement } from "../parsers/xml.ts";
import type { FetchedResource, PoliteFetcher } from "./fetcher.ts";

/**
 * e-Gov 法令API Version 2 adapter. Only endpoints and fields documented in
 * https://laws.e-gov.go.jp/api/2/swagger-ui/lawapi-v2.yaml (v2.1.139) are used:
 *   GET /laws, GET /law_revisions/{law_id_or_num}, GET /law_data/{law_id_or_num_or_revision_id}
 */
export const EGOV_API_BASE = "https://laws.e-gov.go.jp/api/2";

const LAW_ID = /^[0-9]{3}[0-9A-Z]{12}$/;
const REVISION_ID = /^[0-9]{3}[0-9A-Z]{12}_[0-9]{8}_[0-9A-Z]{15}$/;

export interface EgovLawInfo {
  law_type: string;
  law_id: string;
  law_num: string;
  promulgation_date: string | null;
}

export interface EgovRevisionInfo {
  law_revision_id: string;
  law_title: string;
  amendment_promulgate_date: string | null;
  amendment_enforcement_date: string | null;
  amendment_scheduled_enforcement_date: string | null;
  amendment_law_id: string | null;
  amendment_law_num: string | null;
  amendment_law_title: string | null;
  amendment_type: string | null;
  mission: string | null;
  current_revision_status: string | null;
  repeal_status: string | null;
  updated: string | null;
}

export interface EgovLawData {
  lawInfo: EgovLawInfo;
  revisionInfo: EgovRevisionInfo;
  /** The <Law> element of law_full_text. */
  law: XmlElement;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SourceFetchError("content_type", null, `e-Gov ${what} missing`);
  return value as Record<string, unknown>;
}

export function parseLawInfo(value: unknown): EgovLawInfo {
  const o = asObject(value, "law_info");
  const lawId = str(o.law_id);
  if (!lawId || !LAW_ID.test(lawId)) throw new SourceFetchError("content_type", null, "e-Gov law_id invalid");
  return { law_type: str(o.law_type) ?? "", law_id: lawId, law_num: str(o.law_num) ?? "", promulgation_date: str(o.promulgation_date) };
}

export function parseRevisionInfo(value: unknown): EgovRevisionInfo {
  const o = asObject(value, "revision_info");
  const id = str(o.law_revision_id);
  if (!id || !REVISION_ID.test(id)) throw new SourceFetchError("content_type", null, "e-Gov law_revision_id invalid");
  return {
    law_revision_id: id,
    law_title: str(o.law_title) ?? "",
    amendment_promulgate_date: str(o.amendment_promulgate_date),
    amendment_enforcement_date: str(o.amendment_enforcement_date),
    amendment_scheduled_enforcement_date: str(o.amendment_scheduled_enforcement_date),
    amendment_law_id: str(o.amendment_law_id),
    amendment_law_num: str(o.amendment_law_num),
    amendment_law_title: str(o.amendment_law_title),
    amendment_type: str(o.amendment_type),
    mission: str(o.mission),
    current_revision_status: str(o.current_revision_status),
    repeal_status: str(o.repeal_status),
    updated: str(o.updated),
  };
}

function xmlFields(element: XmlElement | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!element) return out;
  for (const child of element.children) if (typeof child !== "string") out[child.name] = textContent(child).trim();
  return out;
}

/** Parses a `law_data` XML response (response_format=xml & law_full_text_format=xml). */
export function parseLawDataXml(bytes: Uint8Array): EgovLawData {
  const root = parseXml(bytes);
  if (root.name !== "law_data_response") throw new SourceFetchError("content_type", null, "not a law_data_response");
  const lawInfo = parseLawInfo(xmlFields(firstChild(root, "law_info")));
  const revisionInfo = parseRevisionInfo(xmlFields(firstChild(root, "revision_info")));
  const fullText = firstChild(root, "law_full_text");
  const law = fullText ? firstChild(fullText, "Law") : null;
  if (!law) throw new SourceFetchError("content_type", null, "law_full_text/Law missing");
  return { lawInfo, revisionInfo, law };
}

export class EgovLawApiV2 {
  private readonly fetcher: PoliteFetcher;
  private readonly base: string;

  constructor(fetcher: PoliteFetcher, base: string = EGOV_API_BASE) {
    this.fetcher = fetcher;
    this.base = base;
  }

  private async json(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries({ ...params, response_format: "json" })) url.searchParams.set(k, v);
    const res = await this.fetcher.get({ url: url.href, accept: ["application/json"], maxBytes: 8 * 1024 * 1024 });
    try {
      return asObject(JSON.parse(new TextDecoder().decode(res.bytes)), "response");
    } catch (failure) {
      if (failure instanceof SourceFetchError) throw failure;
      throw new SourceFetchError("content_type", res.status, "e-Gov response is not JSON");
    }
  }

  /** 法令一覧取得API */
  async searchLaws(params: { lawTitle?: string; lawId?: string }): Promise<Array<{ lawInfo: EgovLawInfo; revisionInfo: EgovRevisionInfo }>> {
    const q: Record<string, string> = { omit_current_revision_info: "true" };
    if (params.lawTitle) q.law_title = params.lawTitle;
    if (params.lawId) q.law_id = params.lawId;
    const body = await this.json("/laws", q);
    const laws = Array.isArray(body.laws) ? body.laws : [];
    return laws.map((l) => {
      const o = asObject(l, "laws[]");
      return { lawInfo: parseLawInfo(o.law_info), revisionInfo: parseRevisionInfo(o.revision_info) };
    });
  }

  /** 法令履歴一覧取得API（新しい順） */
  async lawRevisions(lawId: string): Promise<{ lawInfo: EgovLawInfo; revisions: EgovRevisionInfo[] }> {
    if (!LAW_ID.test(lawId)) throw new RegulatoryValidationError("law_id is not valid");
    const body = await this.json(`/law_revisions/${encodeURIComponent(lawId)}`, {});
    const revisions = Array.isArray(body.revisions) ? body.revisions.map(parseRevisionInfo) : [];
    return { lawInfo: parseLawInfo(body.law_info), revisions };
  }

  /** 法令本文取得API（XML）。Returns the raw response for the registry plus its parse. */
  async lawData(revisionId: string): Promise<{ resource: FetchedResource; data: EgovLawData }> {
    if (!REVISION_ID.test(revisionId)) throw new RegulatoryValidationError("law_revision_id is not valid");
    const url = new URL(`${this.base}/law_data/${encodeURIComponent(revisionId)}`);
    url.searchParams.set("response_format", "xml");
    url.searchParams.set("law_full_text_format", "xml");
    const resource = await this.fetcher.get({ url: url.href, accept: ["application/xml", "text/xml"], maxBytes: 32 * 1024 * 1024 });
    return { resource, data: parseLawDataXml(resource.bytes) };
  }
}
