import { CaseAccessDeniedError } from "../../access/errors.ts";
import { readBoundedJson } from "../../http/body.ts";
import { HttpRequestError } from "../../http/errors.ts";
import { AuthenticationError, type PrincipalAuthenticator } from "../../identity/types.ts";
import { MAX_DOCUMENT_BYTES } from "../documents/formats.ts";
import {
  RegulatoryConflictError,
  RegulatoryNotFoundError,
  RegulatoryStoreUnavailableError,
  RegulatoryValidationError,
  UnsafeDocumentError,
} from "../errors.ts";
import type { FileResult, RegulatoryService } from "../service/regulatory-service.ts";
import { MAPPING_ACTIONS, PATCH_ACTIONS, type MappingActionName, type PatchActionName } from "../service/views.ts";

/**
 * Authenticated Regulatory HTTP boundary (`/api/regulatory/tenants/{tenantId}/...`).
 * The platform reviewer uses the same boundary with tenant `_platform`
 * (`/api/regulatory/tenants/_platform/mappings`).
 * Same contract as the Care Ops and Framework APIs (ADR 0009): Bearer token →
 * PrincipalAuthenticator → tenant membership; identity is never read from the
 * body; strict paths; GET/POST only; no CORS; no-store; stable error envelope.
 *
 * This API never accepts a URL: official sources are fetched only by the
 * catalog-driven fetch job (scripts/regulatory-fetch.ts).
 */
export interface RegulatoryHttpApiOptions {
  authenticator: PrincipalAuthenticator;
  service: RegulatoryService;
  requestIdFactory?: () => string;
  maxJsonBytes?: number;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._:@-]{1,160}$/;
const MAX_ACCESS_TOKEN_LENGTH = 8 * 1024;
const UPLOAD_TYPES = new Set(["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/json"]);

function bearer(request: Request): string {
  const header = request.headers.get("authorization");
  const match = header ? /^Bearer ([^\s,]+)$/i.exec(header) : null;
  if (!match || match[1]!.length > MAX_ACCESS_TOKEN_LENGTH) throw new AuthenticationError();
  return match[1]!;
}

function baseHeaders(requestId: string): Headers {
  return new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    vary: "Authorization",
    "x-request-id": requestId,
  });
}

function json(value: unknown, status: number, requestId: string): Response {
  const headers = baseHeaders(requestId);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(value), { status, headers });
}

function file(result: FileResult, requestId: string): Response {
  const headers = baseHeaders(requestId);
  headers.set("content-type", result.mediaType);
  headers.set("content-disposition", `attachment; filename="${result.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
  // A downloaded file is never rendered as a page of this origin.
  headers.set("content-security-policy", "default-src 'none'; sandbox");
  // Copy into an exact-size buffer: a Node Buffer's .buffer can be a larger shared pool.
  return new Response(new Uint8Array(result.bytes).buffer, { status: 200, headers });
}

function error(code: string, message: string, status: number, requestId: string, details?: Record<string, unknown>): Response {
  return json({ error: { code, message, requestId, ...(details ? { details } : {}) } }, status, requestId);
}

export function regulatoryErrorResponse(failure: unknown, requestId: string): Response {
  if (failure instanceof HttpRequestError) return error(failure.code, failure.message, failure.status, requestId);
  if (failure instanceof AuthenticationError) return error("AUTHENTICATION_REQUIRED", "ログインが必要です。", 401, requestId);
  if (failure instanceof CaseAccessDeniedError) return error("FORBIDDEN", "この操作を行う権限がありません。", 403, requestId);
  // Validation and conflict messages are written for operators and contain no document content.
  if (failure instanceof RegulatoryValidationError) return error(failure.code, failure.message, 400, requestId);
  if (failure instanceof UnsafeDocumentError) return error(failure.code, "ファイルを安全に読み取れませんでした。", 400, requestId, { reason: failure.reason });
  if (failure instanceof RegulatoryNotFoundError) return error("NOT_FOUND", "見つかりません。", 404, requestId);
  if (failure instanceof RegulatoryConflictError) return error(failure.code, failure.message, 409, requestId, { reason: failure.reason });
  if (failure instanceof RegulatoryStoreUnavailableError) return error("REGULATORY_UNAVAILABLE", "保存先に接続できません。時間をおいて再度お試しください。", 503, requestId);
  return error("INTERNAL_ERROR", "Internal server error", 500, requestId);
}

/** Raw request body with a hard size limit (declared and actual). */
export async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (!Number.isInteger(n) || n < 0) throw new HttpRequestError(400, "INVALID_CONTENT_LENGTH", "Invalid Content-Length header");
    if (n > maxBytes) throw new HttpRequestError(413, "REQUEST_BODY_TOO_LARGE", "ファイルが大きすぎます（上限 15MB）。");
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpRequestError(413, "REQUEST_BODY_TOO_LARGE", "ファイルが大きすぎます（上限 15MB）。");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function versionParam(value: string): number | null {
  if (value === "current") return null;
  if (!/^[1-9][0-9]{0,5}$/.test(value)) throw new HttpRequestError(400, "INVALID_PATH", "version is not valid");
  return Number(value);
}

function queryText(url: URL, name: string, max: number): string | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  if (v.length > max) throw new HttpRequestError(400, "INVALID_QUERY", `${name} is too long`);
  return v;
}

export class RegulatoryHttpApi {
  private readonly authenticator: PrincipalAuthenticator;
  private readonly service: RegulatoryService;
  private readonly makeRequestId: () => string;
  private readonly maxJsonBytes: number;

  constructor(options: RegulatoryHttpApiOptions) {
    this.authenticator = options.authenticator;
    this.service = options.service;
    this.makeRequestId = options.requestIdFactory ?? (() => crypto.randomUUID());
    this.maxJsonBytes = options.maxJsonBytes ?? 32 * 1024;
  }

  async handle(request: Request): Promise<Response> {
    const requestId = this.makeRequestId();
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/");
      if (parts.length < 6 || parts[0] !== "" || parts[1] !== "api" || parts[2] !== "regulatory" || parts[3] !== "tenants") {
        throw new HttpRequestError(404, "ROUTE_NOT_FOUND", "Route not found");
      }
      const decoded = parts.slice(4).map((part) => {
        let value: string;
        try {
          value = decodeURIComponent(part);
        } catch {
          throw new HttpRequestError(400, "INVALID_PATH", "Path contains invalid encoding");
        }
        if (!SAFE_SEGMENT.test(value)) throw new HttpRequestError(400, "INVALID_PATH", "Path segment is not valid");
        return value;
      });
      if (request.method !== "GET" && request.method !== "POST") throw new HttpRequestError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      const principal = await this.authenticator.authenticate(bearer(request));
      const [tenantId, ...segments] = decoded as [string, ...string[]];
      const result = await this.route(request, url, tenantId, segments, principal.principalId);
      if (!result) throw new HttpRequestError(404, "ROUTE_NOT_FOUND", "Route not found");
      return "fileName" in result ? file(result, requestId) : json(result.body, result.status, requestId);
    } catch (failure) {
      return regulatoryErrorResponse(failure, requestId);
    }
  }

  private async body(request: Request): Promise<Record<string, unknown>> {
    const value = await readBoundedJson(request, this.maxJsonBytes);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new RegulatoryValidationError("Request body must be an object");
    return value as Record<string, unknown>;
  }

  private async route(request: Request, url: URL, tenantId: string, s: string[], principalId: string): Promise<{ status: number; body: unknown } | FileResult | null> {
    const svc = this.service;
    const get = request.method === "GET";
    const post = request.method === "POST";
    const [a, b, c, d, e] = s;
    const ok = (body: unknown) => ({ status: 200, body });

    if (s.length === 1 && a === "me" && get) return ok(await svc.me(principalId, tenantId));

    if (a === "updates") {
      if (s.length === 1 && get) return ok({ updates: await svc.listUpdates(principalId, tenantId) });
      if (s.length === 2 && get) return ok(await svc.getUpdate(principalId, tenantId, b!, queryText(url, "service", 64)));
    }

    if (a === "documents") {
      if (s.length === 1 && get) return ok({ documents: await svc.listDocuments(principalId, tenantId) });
      if (s.length === 1 && post) {
        const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (!UPLOAD_TYPES.has(type)) throw new HttpRequestError(415, "UNSUPPORTED_MEDIA_TYPE", "Excel（.xlsx）または JSON ファイルを送信してください。");
        const bytes = await readBoundedBytes(request, MAX_DOCUMENT_BYTES);
        const document = await svc.uploadDocument(principalId, tenantId, {
          templateId: queryText(url, "templateId", 64),
          title: queryText(url, "title", 200),
          jurisdiction: queryText(url, "jurisdiction", 32),
          syntheticConfirmed: url.searchParams.get("synthetic") === "confirmed",
          bytes,
        });
        return { status: 201, body: { document } };
      }
      if (s.length === 5 && c === "versions" && e === "file" && get) return svc.documentFile(principalId, tenantId, b!, versionParam(d!));
    }

    if (a === "sources" && s.length === 3 && c === "original" && get) return svc.sourceOriginal(principalId, tenantId, b!);

    if (a === "patch-sets") {
      if (s.length === 1 && get) return ok({ patchSets: await svc.listPatchSets(principalId, tenantId) });
      if (s.length === 1 && post) {
        const body = await this.body(request);
        return { status: 201, body: await svc.startMigration(principalId, tenantId, { updateId: body.updateId, sourceDocumentId: body.sourceDocumentId, serviceType: body.serviceType }) };
      }
      if (s.length === 2 && get) return ok(await svc.getPatchSet(principalId, tenantId, b!));
      if (s.length === 3 && c === "apply" && post) {
        const body = await this.body(request);
        return ok(await svc.apply(principalId, tenantId, b!, body.patchIds));
      }
      if (s.length === 4 && c === "exports" && get) {
        if (d === "history.csv") return svc.historyExport(principalId, tenantId, b!, "csv");
        if (d === "history.json") return svc.historyExport(principalId, tenantId, b!, "json");
        if (d === "evidence.json") return svc.evidenceExport(principalId, tenantId, b!);
      }
    }

    if (a === "patches" && s.length === 3 && post && (PATCH_ACTIONS as readonly string[]).includes(c!)) {
      const body = await this.body(request);
      return ok({ patch: await svc.act(principalId, tenantId, b!, c as PatchActionName, body) });
    }

    // Platform side (tenant `_platform` only; the service refuses any other tenant).
    if (a === "mappings") {
      if (s.length === 1 && get) return ok(await svc.listMappingsForReview(principalId, tenantId));
      if (s.length === 3 && post && (MAPPING_ACTIONS as readonly string[]).includes(c!)) {
        return ok({ mapping: await svc.reviewMapping(principalId, tenantId, b!, c as MappingActionName, await this.body(request)) });
      }
    }

    if (a === "measurements") {
      if (s.length === 2 && b === "report" && get) return ok(await svc.measurementReport(principalId, tenantId));
      if (s.length === 2 && b === "timings" && post) return { status: 201, body: { record: await svc.recordTiming(principalId, tenantId, await this.body(request)) } };
      if (s.length === 2 && b === "observations" && post) return { status: 201, body: { record: await svc.recordObservation(principalId, tenantId, await this.body(request)) } };
    }
    return null;
  }
}
