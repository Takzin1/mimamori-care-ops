import type {
  DocumentView,
  MappingActionName,
  MappingReviewListView,
  MeView,
  MeasurementKpiView,
  PatchActionName,
  PatchSetView,
  UpdateDetailView,
  UpdateSummaryView,
} from "../service/views.ts";
import type { FieldMapping, FieldValue, PatchOperation } from "../types.ts";

/** Error returned by the Regulatory API, with a message written for the operator. */
export class RegulatoryClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reason: string | null;
  constructor(status: number, code: string, message: string, reason: string | null) {
    super(message);
    this.name = "RegulatoryClientError";
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

export interface DownloadedFile {
  blob: Blob;
  fileName: string;
}

/**
 * Browser client of `/api/regulatory/tenants/{tenantId}`. The access token is
 * supplied by the host page (local personas, or the Supabase session in
 * production) and kept in memory only.
 */
export class RegulatoryHttpClient {
  private readonly tenantId: () => string;
  private readonly token: () => string | null;

  /** `tenantId` may change with the signed-in person (an office, or `_platform` for the reviewer). */
  constructor(options: { tenantId: string | (() => string); token: () => string | null }) {
    const tenantId = options.tenantId;
    this.tenantId = typeof tenantId === "string" ? () => tenantId : tenantId;
    this.token = options.token;
  }

  private path(suffix: string): string {
    return `/api/regulatory/tenants/${encodeURIComponent(this.tenantId())}/${suffix}`;
  }

  private async send(method: "GET" | "POST", suffix: string, body?: { json: unknown } | { bytes: Blob; type: string }): Promise<Response> {
    const headers = new Headers();
    const token = this.token();
    if (token) headers.set("authorization", `Bearer ${token}`);
    let payload: BodyInit | undefined;
    if (body && "json" in body) {
      headers.set("content-type", "application/json");
      payload = JSON.stringify(body.json);
    } else if (body) {
      headers.set("content-type", body.type);
      payload = body.bytes;
    }
    let response: Response;
    try {
      response = await fetch(this.path(suffix), { method, headers, body: payload, credentials: "omit", cache: "no-store", redirect: "error" });
    } catch {
      throw new RegulatoryClientError(0, "NETWORK", "サーバーに接続できません。通信状態を確認してください。", null);
    }
    if (!response.ok) {
      let code = "ERROR";
      let message = "処理できませんでした。";
      let reason: string | null = null;
      try {
        const data = (await response.json()) as { error?: { code?: string; message?: string; details?: { reason?: string } } };
        code = data.error?.code ?? code;
        message = data.error?.message ?? message;
        reason = data.error?.details?.reason ?? null;
      } catch {
        // keep the generic message
      }
      throw new RegulatoryClientError(response.status, code, message, reason);
    }
    return response;
  }

  private async json<T>(method: "GET" | "POST", suffix: string, body?: unknown): Promise<T> {
    return (await (await this.send(method, suffix, body === undefined ? undefined : { json: body })).json()) as T;
  }

  me() {
    return this.json<MeView>("GET", "me");
  }
  async updates() {
    return (await this.json<{ updates: UpdateSummaryView[] }>("GET", "updates")).updates;
  }
  update(updateId: string, serviceType: string) {
    return this.json<UpdateDetailView>("GET", `updates/${encodeURIComponent(updateId)}?service=${encodeURIComponent(serviceType)}`);
  }
  async documents() {
    return (await this.json<{ documents: DocumentView[] }>("GET", "documents")).documents;
  }
  async upload(file: File, input: { templateId: string; title: string; jurisdiction: string }) {
    const q = new URLSearchParams({ templateId: input.templateId, title: input.title, jurisdiction: input.jurisdiction || "unknown", synthetic: "confirmed" });
    const response = await this.send("POST", `documents?${q.toString()}`, { bytes: file, type: file.type || "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    return ((await response.json()) as { document: DocumentView }).document;
  }
  startMigration(input: { updateId: string; sourceDocumentId: string; serviceType: string }) {
    return this.json<PatchSetView>("POST", "patch-sets", input);
  }
  patchSet(patchSetId: string) {
    return this.json<PatchSetView>("GET", `patch-sets/${encodeURIComponent(patchSetId)}`);
  }
  async act(patchId: string, action: PatchActionName, body: { expectedUpdatedAt: string; value?: FieldValue; reason?: string }) {
    return (await this.json<{ patch: PatchOperation }>("POST", `patches/${encodeURIComponent(patchId)}/${action}`, body)).patch;
  }
  apply(patchSetId: string) {
    return this.json<{ version: number | null; applied: number; skipped: Array<{ patchId: string; reason: string }> }>("POST", `patch-sets/${encodeURIComponent(patchSetId)}/apply`, {});
  }
  report() {
    return this.json<MeasurementKpiView>("GET", "measurements/report");
  }
  /** Platform reviewer (tenant `_platform`): national field mappings and their basis. */
  mappings() {
    return this.json<MappingReviewListView>("GET", "mappings");
  }
  async reviewMapping(mappingId: string, action: MappingActionName, body: { expectedVersion: number; reason?: string; note?: string }) {
    return (await this.json<{ mapping: FieldMapping }>("POST", `mappings/${encodeURIComponent(mappingId)}/${action}`, body)).mapping;
  }

  async download(suffix: string): Promise<DownloadedFile> {
    const response = await this.send("GET", suffix);
    const disposition = response.headers.get("content-disposition") ?? "";
    const fileName = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "download";
    return { blob: await response.blob(), fileName };
  }
  documentFile(documentId: string, version: number | "current") {
    return this.download(`documents/${encodeURIComponent(documentId)}/versions/${version}/file`);
  }
  exportFile(patchSetId: string, name: "history.csv" | "history.json" | "evidence.json") {
    return this.download(`patch-sets/${encodeURIComponent(patchSetId)}/exports/${name}`);
  }
  sourceOriginal(revisionId: string) {
    return this.download(`sources/${encodeURIComponent(revisionId)}/original`);
  }
}
