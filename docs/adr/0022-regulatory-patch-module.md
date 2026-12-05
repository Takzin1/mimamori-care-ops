# ADR 0022: REGULATORY PATCH module boundary

## Status

Proposed

## Context

Care offices rewrite documents whenever a law, public notice, notice or official form changes.
The cost is not only the edit: it is finding what changed, finding which document fields it touches,
transcribing values, re-checking, and explaining later why a value changed. The MVP has to reduce
that work for one real revision (処遇改善計画書 別紙様式２, 令和６年度 → 令和８年度, 訪問介護) without
touching the Case engine, without new runtime dependencies, and without ever writing a document on
an unverified basis or presenting a modified official form as official.

## Decision

1. **Module beside the Case engine.** `src/regulatory/` depends on `access` (tenant membership,
   roles), `identity` (`PrincipalAuthenticator`), `http` (bounded JSON, error envelope) and the field
   UI's DOM helpers. Nothing in the Case engine or the Framework depends on it; `src/index.ts` is
   unchanged. It is composed by `createRegulatoryModule()` and mounted at `/api/regulatory/`.
2. **Official sources only, from code.** The API never accepts a URL. Sources come from a code
   catalog (`sources/catalog.ts`) and from links on allow-listed official pages; every request and
   redirect hop is checked (https, port 443, host and path allow-list, no IP literals). The e-Gov
   adapter uses only `GET /laws`, `GET /law_revisions/{id}` and `GET /law_data/{id}` from the
   published v2 OpenAPI document.
3. **Immutable originals.** Each retrieved file is stored content-addressed by SHA-256; a different
   hash for the same source becomes a new revision that supersedes the previous one. 公布日・公開日・
   施行日・取得日 are separate fields and are never inferred. Legal force follows the source type
   (law, public notice, notice, Q&A, form, reference) and is shown next to every link.
4. **Deterministic diff, no guessing.** Laws are compared per 編・章・節・条・項・号・別表・附則; forms per
   sheet, label, input cell, formula, data validation and hidden table. Kinds: ADD, MODIFY, DELETE,
   MOVE, RENUMBER, FORMAT_ONLY, EFFECTIVE_DATE_CHANGE, UNKNOWN. Anything that cannot be decided is
   UNKNOWN and needs a person.
5. **Verified mappings only.** Source → Requirement → Template → Field → Patch. A mapping is a
   candidate until a *different* person verifies it; only verified mappings inside their validity
   window produce values. National and local (`local:<地方公共団体コード>`) mappings are separate; an
   unknown jurisdiction holds the field. National mappings are verified at platform level, not by a
   tenant: a platform reviewer is an active `supervisor` membership of the tenant `_platform` and
   verifies, rejects or revokes mappings at `/api/regulatory/tenants/_platform/mappings`; tenant
   members cannot, and platform reviewers cannot read tenant documents. Each decision bumps
   `mappingVersion` and requires `expectedVersion`. A revoked mapping sends approved items that
   depend on it back to review before they are applied. LLM output (behind `LlmAssistPort`; no
   external call in the MVP) can only become a candidate, after schema validation and grounding
   against the official text.
6. **Minimal, reversible patches on the official form.** A migration starts from the official blank
   form (stored as version 1) and writes only declared input cells. After writing, the engine proves
   that no other value, formula, style or package part changed. Every write is a new immutable
   version. Approval and application are separate; application re-checks base version, hash,
   mapping status and current value and sends stale items back to review. Applying twice is a no-op;
   each item can be rolled back in a new version.
7. **Roles on existing memberships.** read: dispatcher, responder, supervisor, auditor; prepare
   (upload, start, modify, hold): dispatcher, supervisor; decide (approve, reject, apply, rollback)
   and measure: supervisor. The acting identity always comes from the membership, never the request.
8. **Evidence, not a guarantee.** Every action appends to a per-tenant hash chain (platform actions
   to a `_platform` chain). Exports carry the chain verification and state that they support audit
   explanations and do not guarantee compliance.
9. **No new dependencies.** ZIP, XML (DOCTYPE/ENTITY refused) and xlsx handling are implemented in
   the module with size, count, ratio and depth limits. Instead of `@types/node`,
   `src/regulatory/node-builtins.d.ts` declares only the Node built-in signatures the module uses.
10. **Persistence behind a port.** `RegulatoryStore` covers registry, diffs, mappings, documents,
    patches, evidence and measurements; `BlobStore` holds originals. In-memory and JSON-file adapters
    serve tests and the local server. Production uses `PostgrestRegulatoryStore` /
    `PostgrestBlobStore` over `db/regulatory_store.sql`, following ADR 0002 and 0016: RLS on every
    table, no client grants, read-only `service_role`, writes only through SECURITY DEFINER RPCs
    with compare-and-swap and `{conflict}` results. The database itself refuses changes to
    document versions, patch sets, evidence, measurements and originals; a verified mapping without
    a second person or a basis; changes to applied patches; and a broken evidence chain.
11. **Opt-in in the production runtime.** `CARE_OPS_REGULATORY_ENABLED=true` mounts the module in
    `SupabaseCareOpsRuntime` behind the existing admission, Supabase Auth and membership directory
    (as ADR 0021 does for the Framework). Off by default: the routes do not exist and no regulatory
    data is read. Official sources are loaded by `scripts/regulatory-fetch.ts --postgrest`.

## Consequences

- One real revision runs end to end (fetch → diff → proposal → approval → xlsx output) with
  fictional office data; the result is reproducible with `npm run regulatory:e2e`.
- Supporting a new form means adding a template profile and verified mappings, not engine code.
  Legacy `.xls` forms (e.g. the 令和８年度 体制届) are registered and flagged `unsupported_format`,
  not converted.
- The API is deployable as a multi-instance service on Supabase PostgreSQL. A production screen
  (Supabase Auth login) and object-lock storage for originals are not built yet
  (`docs/regulatory/05-remaining-issues.md` T11, T12).
- Verifying the national mappings is work for a real, qualified person; the system enforces who may
  do it and records it, but does not do it.
