import { SourcePolicyError } from "../errors.ts";

/**
 * Outbound URL policy for official sources (SSRF boundary).
 *
 * The Regulatory HTTP API never accepts a URL from a caller. URLs come only
 * from the code-defined source catalog or from links extracted from pages on
 * the same allowlisted official hosts, and every one — including each redirect
 * hop — is checked here before any request is made.
 */
export interface HostRule {
  host: string;
  /** Allowed path prefixes on this host. */
  pathPrefixes: readonly string[];
}

export const OFFICIAL_HOST_RULES: readonly HostRule[] = [
  { host: "laws.e-gov.go.jp", pathPrefixes: ["/api/2/", "/law/"] },
  { host: "www.mhlw.go.jp", pathPrefixes: ["/content/", "/stf/", "/shogu-kaizen/"] },
];

const MAX_URL_LENGTH = 2048;

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || /^\[.*\]$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host);
}

export function assertAllowedSourceUrl(raw: string, rules: readonly HostRule[] = OFFICIAL_HOST_RULES): URL {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw new SourcePolicyError("invalid_length");
  }
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) throw new SourcePolicyError("control_or_backslash");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SourcePolicyError("unparseable");
  }
  if (url.protocol !== "https:") throw new SourcePolicyError("https_required");
  if (url.username || url.password) throw new SourcePolicyError("credentials_in_url");
  if (url.port && url.port !== "443") throw new SourcePolicyError("port_not_allowed");
  const host = url.hostname.toLowerCase();
  if (isIpLiteral(host)) throw new SourcePolicyError("ip_literal");
  const rule = rules.find((r) => r.host === host);
  if (!rule) throw new SourcePolicyError("host_not_allowed");
  // URL normalizes "/a/../b"; refuse encoded traversal that a server might decode later.
  if (/%2e|%2f|%5c/i.test(url.pathname)) throw new SourcePolicyError("encoded_path_separator");
  if (!rule.pathPrefixes.some((prefix) => url.pathname.startsWith(prefix))) {
    throw new SourcePolicyError("path_not_allowed");
  }
  url.hash = "";
  return url;
}

export function isAllowedSourceUrl(raw: string, rules: readonly HostRule[] = OFFICIAL_HOST_RULES): boolean {
  try {
    assertAllowedSourceUrl(raw, rules);
    return true;
  } catch {
    return false;
  }
}

/** Private, loopback, link-local, CGNAT, multicast and reserved ranges (IPv4 + IPv6). */
export function isNonPublicAddress(address: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address.replace(/^::ffff:/i, ""));
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = address.toLowerCase();
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80") || v6.startsWith("ff");
}
