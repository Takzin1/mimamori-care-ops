import { SourceFetchError, SourcePolicyError } from "../errors.ts";
import { assertAllowedSourceUrl, type HostRule, OFFICIAL_HOST_RULES } from "../security/url-policy.ts";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface FetchedResource {
  requestedUrl: string;
  /** Final URL after allowed redirects. */
  url: string;
  status: number;
  bytes: Uint8Array;
  mediaType: string;
  etag: string | null;
  lastModified: string | null;
  retrievedAt: string;
  /** True when the server answered 304 to a conditional request; bytes come from the cache. */
  notModified: boolean;
  attempts: number;
}

export interface ConditionalCacheEntry {
  etag: string | null;
  lastModified: string | null;
  resource: FetchedResource;
}

/** Validators for conditional GET (If-None-Match / If-Modified-Since). */
export interface FetchCache {
  get(url: string): Promise<ConditionalCacheEntry | null>;
  put(url: string, entry: ConditionalCacheEntry): Promise<void>;
}

export class InMemoryFetchCache implements FetchCache {
  private readonly entries = new Map<string, ConditionalCacheEntry>();
  async get(url: string) {
    return this.entries.get(url) ?? null;
  }
  async put(url: string, entry: ConditionalCacheEntry) {
    this.entries.set(url, entry);
  }
}

export interface PoliteFetcherOptions {
  fetchImpl?: FetchLike;
  rules?: readonly HostRule[];
  /** Minimum gap between requests to the same host (default 2000 ms). */
  minIntervalMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Base backoff (doubles per attempt). */
  backoffMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  cache?: FetchCache;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface FetchRequest {
  url: string;
  /** Accepted media types (prefix match); empty = any. */
  accept?: readonly string[];
  maxBytes?: number;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Official-source fetcher: allowlisted URLs only, per-host rate limiting,
 * bounded retries with backoff, per-attempt timeout, streamed size limit,
 * manual re-validated redirects and conditional GET caching.
 */
export class PoliteFetcher {
  private readonly fetchImpl: FetchLike;
  private readonly rules: readonly HostRule[];
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;
  private readonly userAgent: string;
  private readonly cache: FetchCache | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lastRequestAt = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: PoliteFetcherOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.rules = options.rules ?? OFFICIAL_HOST_RULES;
    this.minIntervalMs = options.minIntervalMs ?? 2000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.backoffMs = options.backoffMs ?? 1000;
    this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024;
    this.maxRedirects = options.maxRedirects ?? 3;
    this.userAgent = options.userAgent ?? "MimamoriRegulatoryPatch/0.1 (official-source research client)";
    this.cache = options.cache ?? null;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Requests are serialized so the per-host interval holds under concurrency. */
  get(request: FetchRequest): Promise<FetchedResource> {
    const run = this.queue.then(() => this.fetchWithRetry(request));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async throttle(host: string) {
    const last = this.lastRequestAt.get(host);
    if (last !== undefined) {
      const wait = last + this.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
    }
    this.lastRequestAt.set(host, this.now());
  }

  private async fetchWithRetry(request: FetchRequest): Promise<FetchedResource> {
    const start = assertAllowedSourceUrl(request.url, this.rules);
    const cached = this.cache ? await this.cache.get(start.href) : null;
    let lastError: SourceFetchError | null = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const result = await this.fetchOnce(start, request, cached, attempt);
        if (this.cache && !result.notModified && (result.etag || result.lastModified)) {
          await this.cache.put(start.href, { etag: result.etag, lastModified: result.lastModified, resource: result });
        }
        return result;
      } catch (failure) {
        if (failure instanceof SourcePolicyError) throw failure;
        if (!(failure instanceof SourceFetchError)) throw failure;
        lastError = failure;
        const retryable =
          failure.reason === "timeout" ||
          failure.reason === "network" ||
          (failure.reason === "http_status" && failure.status !== null && RETRYABLE_STATUS.has(failure.status));
        if (!retryable || attempt === this.maxAttempts) throw failure;
        await this.sleep(this.backoffMs * 2 ** (attempt - 1));
      }
    }
    throw lastError ?? new SourceFetchError("network");
  }

  private async fetchOnce(
    start: URL,
    request: FetchRequest,
    cached: ConditionalCacheEntry | null,
    attempt: number,
  ): Promise<FetchedResource> {
    let url = start;
    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      await this.throttle(url.hostname);
      const headers: Record<string, string> = { "user-agent": this.userAgent, accept: "*/*" };
      if (hop === 0 && cached) {
        if (cached.etag) headers["if-none-match"] = cached.etag;
        if (cached.lastModified) headers["if-modified-since"] = cached.lastModified;
      }
      let response: Response;
      try {
        response = await this.fetchImpl(url.href, {
          method: "GET",
          redirect: "manual",
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (failure) {
        const name = (failure as { name?: string })?.name;
        throw new SourceFetchError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
      }
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) throw new SourceFetchError("redirect", response.status);
        // Each hop is re-validated: a redirect can never leave the allowlist.
        url = assertAllowedSourceUrl(new URL(location, url).href, this.rules);
        continue;
      }
      if (response.status === 304 && cached) {
        await response.body?.cancel();
        return { ...cached.resource, notModified: true, retrievedAt: new Date(this.now()).toISOString(), attempts: attempt };
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new SourceFetchError("http_status", response.status);
      }
      const mediaType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
      if (request.accept?.length && !request.accept.some((prefix) => mediaType.startsWith(prefix))) {
        await response.body?.cancel();
        throw new SourceFetchError("content_type", response.status, `Unexpected content type: ${mediaType}`);
      }
      const bytes = await this.readBounded(response, request.maxBytes ?? this.maxBytes);
      return {
        requestedUrl: start.href,
        url: url.href,
        status: response.status,
        bytes,
        mediaType,
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        retrievedAt: new Date(this.now()).toISOString(),
        notModified: false,
        attempts: attempt,
      };
    }
    throw new SourceFetchError("redirect", null, "Too many redirects");
  }

  private async readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
    const declared = Number(response.headers.get("content-length") ?? "NaN");
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new SourceFetchError("too_large", response.status);
    }
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new SourceFetchError("too_large", response.status);
        }
        chunks.push(value);
      }
    } catch (failure) {
      if (failure instanceof SourceFetchError) throw failure;
      const name = (failure as { name?: string })?.name;
      throw new SourceFetchError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}
