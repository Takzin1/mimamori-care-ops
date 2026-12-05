import assert from "node:assert/strict";
import test from "node:test";

import {
  createCareOpsDeployment,
  createSupabaseCareOpsRuntime,
  parseCareOpsDeploymentEnvironment,
  validateCareOpsDeploymentEnvironment,
  type CaseSlaPolicy,
  type DeploymentEnvironmentInput,
} from "../src/index.ts";

/**
 * T2 (ADR 0022): the REGULATORY PATCH API is mounted in the production
 * composition behind CARE_OPS_REGULATORY_ENABLED, with the existing Supabase
 * Auth authenticator, the existing membership directory and the PostgreSQL
 * store (service-role RPCs only).
 */
const SUPABASE_URL = "https://project.supabase.co";
const USER_TOKEN = "user-session-token";
const REVIEWER_TOKEN = "reviewer-session-token";
const minute = 60_000;
const stage = { acknowledgeWithinMs: 5 * minute, assignWithinMs: 5 * minute, firstActionWithinMs: 5 * minute, handoffAcceptWithinMs: 5 * minute, completeWithinMs: 30 * minute };
const policy: CaseSlaPolicy = { critical: stage, high: stage, normal: stage, low: stage };

function env(overrides: DeploymentEnvironmentInput = {}): DeploymentEnvironmentInput {
  return {
    CARE_OPS_ENVIRONMENT: "staging",
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: "publishable-key",
    SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
    CARE_OPS_CONSOLE_ORIGINS: "https://console.example.test",
    CARE_OPS_SLA_POLICIES_JSON: JSON.stringify({ "provider-a": policy }),
    ...overrides,
  };
}

test("the Regulatory API is an opt-in deployment setting", () => {
  assert.equal(parseCareOpsDeploymentEnvironment(env()).regulatoryEnabled, false);
  assert.equal(parseCareOpsDeploymentEnvironment(env({ CARE_OPS_REGULATORY_ENABLED: "true" })).regulatoryEnabled, true);
  assert.equal(parseCareOpsDeploymentEnvironment(env({ CARE_OPS_REGULATORY_ENABLED: "false" })).regulatoryEnabled, false);
  assert.throws(() => parseCareOpsDeploymentEnvironment(env({ CARE_OPS_REGULATORY_ENABLED: "1" })), /CARE_OPS_REGULATORY_ENABLED must be true or false/);
  assert.equal(validateCareOpsDeploymentEnvironment(env({ CARE_OPS_REGULATORY_ENABLED: "true" })).regulatoryEnabled, true);
});

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** Fake Supabase Auth + PostgREST (memberships and regulatory RPCs); records every outbound call. */
function boundary() {
  const calls: Array<{ path: string; apikey: string | null; authorization: string | null; body: string | null }> = [];
  const fetchImpl = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input.toString());
    const headers = new Headers(init.headers);
    calls.push({ path: url.pathname, apikey: headers.get("apikey"), authorization: headers.get("authorization"), body: typeof init.body === "string" ? init.body : null });
    if (url.pathname === "/auth/v1/user") {
      const token = headers.get("authorization");
      if (token === `Bearer ${USER_TOKEN}`) return json({ id: "principal-a" });
      if (token === `Bearer ${REVIEWER_TOKEN}`) return json({ id: "principal-reviewer" });
      return json({ message: "invalid JWT" }, 401);
    }
    if (url.pathname === "/rest/v1/care_tenant_memberships") {
      const rows = [
        { tenant_id: "provider-a", principal_id: "principal-a", actor_id: "sup-a", roles: ["supervisor"], active: true },
        { tenant_id: "_platform", principal_id: "principal-reviewer", actor_id: "platform:reviewer-1", roles: ["supervisor"], active: true },
      ];
      const tenant = url.searchParams.get("tenant_id");
      const principal = url.searchParams.get("principal_id");
      return json(rows.filter((r) => `eq.${r.tenant_id}` === tenant && `eq.${r.principal_id}` === principal));
    }
    const rpc = /^\/rest\/v1\/rpc\/(regulatory_[a-z_]+)$/.exec(url.pathname)?.[1];
    if (rpc === "regulatory_list_updates") return json({ updates: [] });
    if (rpc === "regulatory_list_templates") return json({ templates: [] });
    if (rpc === "regulatory_list_mappings") return json({ mappings: [] });
    if (rpc) return json({ message: "unexpected rpc" }, 500);
    return json({ message: "unexpected" }, 500);
  };
  return { calls, fetchImpl };
}

function runtime(regulatoryEnabled: boolean, fetchImpl: ReturnType<typeof boundary>["fetchImpl"]) {
  return createSupabaseCareOpsRuntime({ supabaseUrl: SUPABASE_URL, publishableKey: "publishable-key", serviceRoleKey: "service-role-key", slaPolicies: { "provider-a": policy }, fetchImpl, regulatoryEnabled });
}

const get = (path: string, token: string) => new Request(`https://care-ops.example.test${path}`, { headers: { authorization: `Bearer ${token}` } });

test("default runtime has no Regulatory routes and touches no regulatory data", async () => {
  const { calls, fetchImpl } = boundary();
  const response = await runtime(false, fetchImpl).handle(get("/api/regulatory/tenants/provider-a/updates", USER_TOKEN));
  assert.equal(response.status, 404);
  assert.equal(calls.some((c) => c.path.startsWith("/rest/v1/rpc/regulatory_")), false);
});

test("enabled runtime: Supabase Auth, the existing memberships, and service-role RPCs to db/regulatory_store.sql", async () => {
  const { calls, fetchImpl } = boundary();
  const app = runtime(true, fetchImpl);

  const me = await app.handle(get("/api/regulatory/tenants/provider-a/me", USER_TOKEN));
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { tenantId: "provider-a", scope: "tenant", actorId: "sup-a", roles: ["supervisor"], can: { prepare: true, decide: true, measure: true, reviewMappings: false } });
  assert.ok(calls.some((c) => c.path === "/auth/v1/user"), "the token is verified by Supabase Auth");
  assert.ok(calls.some((c) => c.path === "/rest/v1/care_tenant_memberships"), "roles come from the existing membership directory");

  calls.length = 0;
  const updates = await app.handle(get("/api/regulatory/tenants/provider-a/updates", USER_TOKEN));
  assert.equal(updates.status, 200);
  assert.deepEqual(await updates.json(), { updates: [] });
  const rpc = calls.find((c) => c.path === "/rest/v1/rpc/regulatory_list_updates")!;
  assert.equal(rpc.body, JSON.stringify({ p_payload: {} }));
  assert.equal(rpc.apikey, "service-role-key");
  assert.equal(rpc.authorization, "Bearer service-role-key");
  assert.equal(calls.some((c) => c.path.startsWith("/rest/v1/") && c.authorization === `Bearer ${USER_TOKEN}`), false, "the user's token never reaches PostgREST");

  // The platform reviewer is a member of `_platform` in the same directory.
  const review = await app.handle(get("/api/regulatory/tenants/_platform/mappings", REVIEWER_TOKEN));
  assert.equal(review.status, 200);
  assert.deepEqual(await review.json(), { mappings: [], counts: { candidate: 0, verified: 0, rejected: 0 } });
  assert.equal((await app.handle(get("/api/regulatory/tenants/_platform/mappings", USER_TOKEN))).status, 403, "an office supervisor is not a platform reviewer");
  assert.equal((await app.handle(get("/api/regulatory/tenants/provider-a/updates", REVIEWER_TOKEN))).status, 403);

  calls.length = 0;
  const denied = await app.handle(get("/api/regulatory/tenants/provider-a/updates", "not-a-valid-token"));
  assert.equal(denied.status, 401);
  assert.equal(calls.some((c) => c.path.startsWith("/rest/v1/")), false, "no data access before authentication");

  // The Case API is unchanged next to it.
  const queue = await app.handle(get("/api/care-ops/tenants/provider-a/queue", "not-a-valid-token"));
  assert.equal(queue.status, 401);
});

test("enabled runtime: a store outage is a 503, never a silent empty answer", async () => {
  const { fetchImpl } = boundary();
  const down = async (input: string | URL, init?: RequestInit) => (new URL(input.toString()).pathname.startsWith("/rest/v1/rpc/") ? json({ message: "relation does not exist" }, 404) : fetchImpl(input, init));
  const response = await runtime(true, down).handle(get("/api/regulatory/tenants/provider-a/updates", USER_TOKEN));
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "REGULATORY_UNAVAILABLE");
});

test("the operational deployment routes /api/regulatory/ through admission to the mounted API", async () => {
  const { calls, fetchImpl } = boundary();
  let admitted = 0;
  const app = createCareOpsDeployment({
    env: env({ CARE_OPS_REGULATORY_ENABLED: "true" }),
    admission: {
      admit: () => {
        admitted += 1;
        return { allowed: true };
      },
    },
    fetchImpl,
    requestIdFactory: () => "deployment-request-id",
  });
  const response = await app.handle(get("/api/regulatory/tenants/provider-a/updates", USER_TOKEN));
  assert.equal(response.status, 200);
  assert.ok(admitted >= 1, "request admission ran first");
  assert.ok(calls.some((c) => c.path === "/rest/v1/rpc/regulatory_list_updates"));
});
