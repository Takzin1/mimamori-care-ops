/**
 * Regulatory Module errors. Messages are safe to show to operators: they never
 * contain document contents, tokens or personal data.
 */
export class RegulatoryValidationError extends Error {
  readonly code = "REGULATORY_INVALID_REQUEST";

  constructor(message: string) {
    super(message);
    this.name = "RegulatoryValidationError";
  }
}

export class RegulatoryNotFoundError extends Error {
  readonly code = "REGULATORY_NOT_FOUND";

  constructor(message = "Not found") {
    super(message);
    this.name = "RegulatoryNotFoundError";
  }
}

export type RegulatoryConflictReason =
  | "document_version_stale"
  | "document_hash_mismatch"
  | "patch_status_changed"
  | "patch_not_approved"
  | "patch_already_applied"
  | "mapping_not_verified"
  | "target_cell_has_formula"
  | "target_value_changed"
  | "self_verification"
  | "mapping_status_changed"
  | "template_mismatch"
  | "patch_on_hold"
  | "unintended_change"
  | "duplicate";

export class RegulatoryConflictError extends Error {
  readonly code = "REGULATORY_CONFLICT";
  readonly reason: RegulatoryConflictReason;

  constructor(reason: RegulatoryConflictReason, message?: string) {
    super(message ?? `Regulatory conflict: ${reason}`);
    this.name = "RegulatoryConflictError";
    this.reason = reason;
  }
}

/** Outbound URL refused by the SSRF policy (never fetched). */
export class SourcePolicyError extends Error {
  readonly code = "SOURCE_URL_REFUSED";
  readonly reason: string;

  constructor(reason: string) {
    super(`Source URL refused: ${reason}`);
    this.name = "SourcePolicyError";
    this.reason = reason;
  }
}

/** Upstream could not be fetched (after retries) or returned an unusable response. */
export class SourceFetchError extends Error {
  readonly code = "SOURCE_FETCH_FAILED";
  readonly reason: "timeout" | "network" | "http_status" | "too_large" | "content_type" | "redirect";
  readonly status: number | null;

  constructor(reason: SourceFetchError["reason"], status: number | null = null, message?: string) {
    super(message ?? `Source fetch failed: ${reason}${status ? ` (${status})` : ""}`);
    this.name = "SourceFetchError";
    this.reason = reason;
    this.status = status;
  }
}

/** Untrusted file rejected before or during parsing (zip bomb, XXE, corrupt, wrong type). */
export class UnsafeDocumentError extends Error {
  readonly code = "UNSAFE_DOCUMENT";
  readonly reason: string;

  constructor(reason: string) {
    super(`Document rejected: ${reason}`);
    this.name = "UnsafeDocumentError";
    this.reason = reason;
  }
}

export class RegulatoryStoreUnavailableError extends Error {
  readonly code = "REGULATORY_STORE_UNAVAILABLE";

  constructor(message = "Regulatory store is unavailable") {
    super(message);
    this.name = "RegulatoryStoreUnavailableError";
  }
}
