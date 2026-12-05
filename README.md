# Mimamori Care Ops

**見守りのラストワンマイルを、支援完了まで。**

[![CI](https://github.com/Takzin1/mimamori-care-ops/actions/workflows/ci.yml/badge.svg)](https://github.com/Takzin1/mimamori-care-ops/actions/workflows/ci.yml)

Mimamori Care Ops is a **Care Operations Engine** for turning a signal that requires human attention into a **verifiably completed support case**.

> Detection is upstream. Notification is upstream.
> The product boundary starts where accountable human action begins.

## Status

**Architecture / core prototype — not production-ready.**

What is already implemented and tested:

- strict Case state machine
- append-only operational events + replay
- accountable assignment and handoff
- evidence-backed completion
- optimistic concurrency / stale-write rejection
- tenant-scoped persistence contract
- production identity boundary + persistent tenant membership
- audited membership provisioning / revocation control plane
- authenticated Care Ops HTTP boundary for Queue / Case / metrics / commands
- LINE access-token identity provider and authenticated staff manual-signal intake (ADR 0019)
- server-only Supabase runtime composition with explicit credential routing
- browser-safe Care Ops API client with per-request token provider
- ephemeral browser session coordinator with explicit 401/reauth handling
- Supabase browser Auth reference bridge with no Care Ops token persistence
- renderer-neutral live Console workspace with race/conflict handling
- server-projected operator / Case capabilities from shared Core + RBAC rules
- dependency-free live Console DOM renderer driven by server capabilities
- operational health/readiness + non-PII structured log/metrics boundary
- tenant staff membership + role-based command authorization
- retry-safe Signal idempotency + immutable Case lineage
- explicit Case priority + deterministic SLA/aging evaluation
- authorized, explainable Case Queue projection
- production-facing Supabase/PostgREST CaseRepository adapter
- transactional outbox with worker lease/retry/dead-letter semantics
- payload-free outbox health monitoring for operations
- safe synthetic staging preflight for liveness/readiness, exact Origin/CORS, and unauthenticated fail-closed checks
- real PostgreSQL 17 integration CI
- Postgres/Supabase Case Store contract with RLS and fail-closed RPC access
- bounded Supabase/PostgREST outbound request deadlines
- fail-closed pre-handler request-admission boundary
- immutable CI action/image refs and integrity-pinned TypeScript toolchain
- Time to Completion and supporting operational metrics
- REGULATORY PATCH MVP (ADR 0022): official-source registry, regulatory diff, verified field mappings, minimal-change xlsx patches with human approval, evidence trail — run end to end on a real revision with fictional office data
- REGULATORY PATCH platform mapping review (four-eyes, revoke), Postgres store `db/regulatory_store.sql` with RLS and RPC-only writes, and an opt-in production mount (`CARE_OPS_REGULATORY_ENABLED`)

Not yet production-ready:

- intentionally provisioned production Auth environment and login/session UX
- production admin credential provisioning / execution path for the membership control plane
- production Auth-provider/login UX and live Console deployment
- intentionally provisioned staging/production observability providers, alert ownership, and completed operational drills
- production shared/edge request-admission provider and thresholds
- final repository branch-protection / reviewer deployment settings
- REGULATORY PATCH: mapping verification by a real reviewer, production screen (Supabase Auth login), object-lock storage for originals and measured time savings — see [remaining issues](docs/regulatory/05-remaining-issues.md)

See [Project Status](docs/project-status.md) and the open GitHub Issues for the active roadmap.

## The problem boundary

Many monitoring products stop at detection or notification.

Mimamori Care Ops begins after a signal exists and a human still needs to answer:

1. Who owns this Case?
2. Has anyone acknowledged it?
3. What action started?
4. Did responsibility transfer safely?
5. Was support actually completed?
6. What evidence proves completion?
7. How long did completion take?

The system is designed around this operational chain:

```text
Signal
  -> Case
  -> Acknowledge
  -> Assign
  -> Action
  -> Handoff
  -> Completion
  -> Close
```

## Architecture

```mermaid
flowchart LR
  S[Signal Adapter] --> A[CaseService]
  I[Authenticated Principal] --> M[Tenant Membership]
  M --> A
  A --> C[Pure Case Core]
  C --> P[Case Repository]
  P --> CS[(Current Snapshot)]
  P --> E[(Append-only Events)]
  E --> R[Replay / Metrics]
```

The Core intentionally does **not** know about LINE, Supabase, UI frameworks, municipalities, sensors, or AI providers.

### Core invariants

- **No ownership gap during handoff**
  The outgoing responder remains accountable until the target explicitly accepts.

- **No status-only completion**
  Completion requires an outcome, summary, accountable actor, timestamp, and evidence.

- **No stale overwrite**
  Commands carry `expectedVersion`; stale writes fail instead of winning silently.

- **No cross-tenant addressing by Case ID alone**
  Persistence is scoped by `tenantId + caseId`.

- **No caller-controlled audit actor**
  Application commands bind `principalId -> trusted membership -> actorId`.

- **No duplicate Case from Signal retry**
  `tenantId + sourceAdapter + sourceSignalId` is the idempotency boundary.

- **No hidden SLA clock reset**
  Priority changes are explicit events and do not reset elapsed operational time.

- **Replayable operations**
  Current Case state can be reconstructed from the event stream.

Read the full [Architecture](docs/architecture.md).

## North-star KPI

**Time to Completion (TTC)**

Supporting metrics:

- Time to Acknowledge
- Time to Assignment
- Time to First Action
- Handoff Count
- Reopen Rate
- Unassigned Aging
- SLA Breach

The optimization target is not notification volume or AI usage. It is **verifiable support completion**.

## Repository map

```text
src/
  core/          pure Case state machine and metrics
  access/        tenant staff membership and authorization
  application/   operational orchestration
  http/          authenticated Web Request/Response transport
  runtime/        server-only application/operational runtime composition
  deployment/     validated staging/production environment + composition root
  client/         browser-safe HTTP API client
  session/        ephemeral browser session coordination
  console/        live Console workspace state
  console-web/    dependency-free live Console DOM renderer
  persistence/   repository contracts and in-memory reference adapter
  regulatory/    REGULATORY PATCH: official sources → diff → field mapping → approved minimal patches

db/
  case_store.sql Postgres/Supabase persistence contract

tests/
  core, persistence, authorization, E2E and SQL invariants

docs/
  architecture, Case Queue contract, reviewer guide, demo scenario, ADRs and release readiness
```

## REGULATORY PATCH

**書類のすべてではなく、変わったところだけ。**

A separate module (`src/regulatory/`, [ADR 0022](docs/adr/0022-regulatory-patch-module.md)) that reduces the document work caused by changes to care-insurance laws, notices and official forms. It fetches official sources (e-Gov 法令API v2, 厚生労働省) into an immutable SHA-256 registry, compares old and new versions, links the changes to document fields through human-verified mappings, and writes only the approved input cells into the new official form — verifying afterwards that nothing else changed. Approval and application are separate steps, every write is a new version, each item can be rolled back, and every action is on a hash-chained evidence trail.

The MVP runs end to end on a real revision — 処遇改善計画書（別紙様式２）令和６年度 → 令和８年度, 訪問介護 — with fictional office data:

```bash
NODE_USE_ENV_PROXY=1 npm run regulatory:e2e    # fetch → diff → proposal → approval → xlsx, then verify
npm run regulatory:e2e -- --offline-fixtures   # same, from the recorded official files
npm run regulatory:demo                        # 3-screen UI on http://127.0.0.1:8787/ (fictional personas)
```

National field mappings stay candidates until a platform reviewer — a `supervisor` of the tenant `_platform`, never the proposer — verifies them on the 「対応関係の確認」 screen; no patch is proposed from an unverified mapping. In production, `CARE_OPS_REGULATORY_ENABLED=true` mounts `/api/regulatory/` behind the existing admission, Supabase Auth and memberships, over `db/regulatory_store.sql` (see [deployment environment](docs/deployment-environment.md)).

Measured on 2026-12-05: 26 fields, 18 carried over for approval only, 8 needing a person (new or changed-meaning fields); 34 of 272 form changes shown; 26 cells changed, 0 formulas, styles or other parts changed; 26/26 changes with evidence. **Human time savings are not measured yet** and are not claimed.

Docs: [overview and deliverables](docs/regulatory/README.md) · [audit](docs/regulatory/00-codebase-audit.md) · [architecture](docs/regulatory/01-architecture.md) · [local start](docs/regulatory/02-local-start.md) · [demo scenario](docs/regulatory/03-demo-scenario.md) · [measured results](docs/regulatory/04-measured-results.md) · [remaining issues](docs/regulatory/05-remaining-issues.md)

## Responder Console reviewer demo

A browser-only synthetic demo is included at:

```
demo/responder-console/index.html
```

It demonstrates the GK workflow without production credentials or real resident data:

```
NEW
→ ACKNOWLEDGED
→ ASSIGNED
→ IN_PROGRESS
→ HANDOFF_PENDING
→ IN_PROGRESS
→ COMPLETED + evidence
→ CLOSED
```

The demo is intentionally disconnected from production data until production identity integration is implemented.

Deployment guide: [Reviewer Demo Deployment](docs/reviewer-demo-deployment.md). A dedicated Vercel project is required; do not reuse legacy Mimamori projects.

## External review

Start with the [External Review Package](docs/external-review.md) for the current capability/evidence boundary, known gaps, CI evidence, and security review path.

Repository workflow and branch-protection recommendations are documented in [Repository Governance](docs/repository-governance.md). Release semantics are documented in [Release Policy](docs/release-policy.md).

Operational references:
- [Membership Administration Runbook](docs/membership-admin-runbook.md)
- [Production Auth Provider Wiring](docs/production-auth-provider.md)
- [Operations and Observability Baseline](docs/operations-observability.md)
- [Incident Response](docs/incident-response.md)
- [Backup, Restore, and Rollback](docs/backup-restore-rollback.md)
- [Outbox and Dead-Letter Operations](docs/outbox-operations.md)
- [Deployment Environment Contract](docs/deployment-environment.md)
- [Staging Evidence Template](docs/staging-evidence-template.md)
- [Production Evidence Index](docs/production-evidence-index.md)

## Review this repository in 10 minutes

Start here:

1. [Reviewer Guide](docs/reviewer-guide.md)
2. [Architecture](docs/architecture.md)
3. [ADR 0001 — Last-mile product boundary](docs/adr/0001-last-mile-product-boundary.md)
4. [ADR 0002 — Tenant-scoped persistence](docs/adr/0002-tenant-scoped-persistence.md)
5. [ADR 0003 — Tenant staff authorization](docs/adr/0003-tenant-staff-command-authorization.md)
6. [ADR 0004 — Signal idempotency](docs/adr/0004-signal-idempotency.md)
7. [ADR 0005 — Priority and SLA aging](docs/adr/0005-priority-sla-aging.md)
8. [ADR 0006 — Transactional outbox](docs/adr/0006-transactional-outbox.md)
9. [ADR 0007 — Production identity boundary](docs/adr/0007-production-identity-boundary.md)
10. [ADR 0008 — Audited membership control plane](docs/adr/0008-audited-membership-control-plane.md)
11. [ADR 0009 — Authenticated HTTP boundary](docs/adr/0009-authenticated-http-boundary.md)
12. [HTTP API](docs/http-api.md)
13. [ADR 0010 — Server runtime composition](docs/adr/0010-server-runtime-composition.md)
14. [Server Runtime](docs/server-runtime.md)
15. [ADR 0011 — Browser client/session boundary](docs/adr/0011-browser-client-session-boundary.md)
16. [Browser Client](docs/browser-client.md)
17. [ADR 0012 — Ephemeral session coordinator](docs/adr/0012-ephemeral-session-coordinator.md)
18. [Browser Session](docs/browser-session.md)
19. [ADR 0013 — Live Console workspace](docs/adr/0013-live-console-workspace.md)
20. [Live Console Workspace](docs/live-console-workspace.md)
21. [ADR 0014 — Server-projected Console capabilities](docs/adr/0014-server-projected-console-capabilities.md)
22. [Console Capabilities](docs/console-capabilities.md)
23. [ADR 0015 — Dependency-free Console renderer](docs/adr/0015-dependency-free-console-renderer.md)
24. [Live Console Web Renderer](docs/live-console-web-renderer.md)
25. `tests/application-case-service.test.ts`
26. `tests/identity.test.ts`
27. `tests/http-api.test.ts`
28. `tests/sla.test.ts`
29. [Responder Console contract](docs/responder-console.md)
30. `demo/responder-console/index.html`
31. `db/case_store.sql`

## Development

Requirements:

- Node.js 24+

Run:

```bash
npm run typecheck
npm test
npm run test:coverage
```

Before deployment, copy `.env.example` to a local ignored environment file or configure the same variables in the provider, then validate the configuration without making network requests:

```bash
npm run config:validate
```

The config doctor emits only non-secret metadata and never prints credential values.

After a synthetic staging API and exact Console origin are provisioned, run the credential-free boundary preflight:

```bash
npm run preflight:staging -- \
  --base-url https://api.example.test \
  --console-origin https://console.example.test
```

The preflight sends no access token, resident data, Case payload, or completion evidence. It verifies liveness/readiness, unexpected-Origin rejection, the narrow CORS contract, and fail-closed unauthenticated browser behavior.

The repository keeps runtime dependencies at zero. TypeScript 5.9.2 is an exact devDependency installed from the committed integrity lockfile with frozen `npm ci` in CI.

## Security and data policy

This repository is designed around **synthetic development/test data only**.

Do not commit:

- real resident names or identifiers
- medical or care records
- phone numbers / LINE IDs
- production credentials
- access tokens
- service-role keys
- real completion evidence containing personal information

See [SECURITY.md](SECURITY.md) and [Security Model](docs/security-model.md).

## Product boundary

This repository is **not** intended to become:

- a generic monitoring app
- a municipal super-app
- a sensor platform
- a notification-volume optimization product
- an AI-first decision maker

AI may assist normalization, summarization, extraction, or triage suggestions. AI must not silently complete a Case, accept a handoff, replace accountable human ownership, or rewrite operational evidence.

## Lineage

Source PoC repository:

- `Takzin1/mimamori-kun`
- Frozen reference branch: `release/mimamori-poc-2026`
- Frozen reference commit: `73d8f95aa6b3e860b632e6d35a9413abbd9df4f2`

This repository does **not** copy the legacy application wholesale. Only validated operational primitives are reintroduced deliberately.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Architectural changes should be recorded as ADRs and must preserve the documented operational invariants.
