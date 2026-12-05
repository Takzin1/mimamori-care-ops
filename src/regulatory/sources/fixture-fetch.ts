import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { sha256Hex } from "../util/text.ts";

/**
 * Offline replay of recorded official responses (regression fixtures).
 * The manifest pins every body by SHA-256 of the original bytes, so a fixture
 * cannot silently drift from what the official site served.
 */
export interface FixtureEntry {
  url: string;
  file: string;
  gzip: boolean;
  sha256: string;
  mediaType: string;
  lastModified: string | null;
  etag: string | null;
  retrievedAt: string;
}

export interface FixtureManifest {
  recordedAt: string;
  attribution: string;
  entries: FixtureEntry[];
}

export function loadFixtureManifest(dir: string): FixtureManifest {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as FixtureManifest;
}

export function readFixtureBody(dir: string, entry: FixtureEntry): Uint8Array {
  const raw = new Uint8Array(readFileSync(join(dir, entry.file)));
  const body = entry.gzip ? new Uint8Array(gunzipSync(raw)) : raw;
  if (sha256Hex(body) !== entry.sha256) throw new Error(`fixture ${entry.file} does not match its recorded SHA-256`);
  return body;
}

export interface FixtureFetchOptions {
  /** URL → override (e.g. simulate a replaced file or an outage). */
  overrides?: Map<string, { status: number; body?: Uint8Array; mediaType?: string; delayMs?: number; headers?: Record<string, string> }>;
}

/** A `fetch`-compatible function that serves only recorded URLs (404 otherwise). */
export function fixtureFetch(dir: string, options: FixtureFetchOptions = {}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const manifest = loadFixtureManifest(dir);
  const byUrl = new Map(manifest.entries.map((e) => [e.url, e]));
  const cache = new Map<string, Uint8Array>();
  return async (input, init) => {
    const url = String(input);
    const override = options.overrides?.get(url);
    if (override) {
      if (override.delayMs) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, override.delayMs);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
          });
        });
      }
      return new Response(override.body ? override.body.slice() : null, {
        status: override.status,
        headers: { "content-type": override.mediaType ?? "application/octet-stream", ...(override.headers ?? {}) },
      });
    }
    const entry = byUrl.get(url);
    if (!entry) return new Response(null, { status: 404 });
    let body = cache.get(url);
    if (!body) {
      body = readFixtureBody(dir, entry);
      cache.set(url, body);
    }
    const headers: Record<string, string> = { "content-type": entry.mediaType, "content-length": String(body.byteLength) };
    if (entry.lastModified) headers["last-modified"] = entry.lastModified;
    if (entry.etag) headers.etag = entry.etag;
    return new Response(body.slice(), { status: 200, headers });
  };
}
