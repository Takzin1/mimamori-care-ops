import type { StaffRole, TenantMembership } from "../../access/types.ts";
import { AuthenticationError, type PrincipalAuthenticator } from "../../identity/types.ts";
import { PLATFORM_TENANT } from "../evidence/evidence-trail.ts";

/**
 * Fictional personas for the local verification server only (127.0.0.1).
 * Tokens are random per server start and never written to disk. Production
 * uses the existing Supabase Auth authenticator and membership directory.
 */
export const LOCAL_TENANT = "demo-houmon-kaigo";

export interface LocalPersona {
  principalId: string;
  actorId: string;
  label: string;
  roleLabel: string;
  roles: StaffRole[];
  /** `office`: the fictional 事業所 tenant; `platform`: the national-rule reviewer (`_platform`). */
  scope: "office" | "platform";
  tenantId: string;
  token: string;
}

const DEFINITIONS: Array<Omit<LocalPersona, "token" | "tenantId">> = [
  { principalId: "local-staff", actorId: "jimu-tanto-kakuu", label: "事務担当（架空）", roleLabel: "書類の準備・入力", roles: ["dispatcher"], scope: "office" },
  { principalId: "local-manager", actorId: "kanrisha-kakuu", label: "管理者（架空）", roleLabel: "承認・反映", roles: ["supervisor"], scope: "office" },
  { principalId: "local-auditor", actorId: "kansa-tanto-kakuu", label: "監査担当（架空）", roleLabel: "閲覧のみ", roles: ["auditor"], scope: "office" },
  // Reviews the national field mappings. Not a member of the office tenant.
  { principalId: "local-kanshusha", actorId: "platform:kanshusha-kakuu", label: "監修者（架空）", roleLabel: "対応関係の確認（全国共通）", roles: ["supervisor"], scope: "platform" },
];

export function createLocalPersonas(
  randomToken: () => string,
  tenantId: string = LOCAL_TENANT,
): { personas: LocalPersona[]; memberships: TenantMembership[]; authenticator: PrincipalAuthenticator } {
  const personas = DEFINITIONS.map((d) => ({ ...d, tenantId: d.scope === "platform" ? PLATFORM_TENANT : tenantId, token: randomToken() }));
  const byToken = new Map(personas.map((p) => [p.token, p.principalId]));
  return {
    personas,
    memberships: personas.map((p) => ({ tenantId: p.tenantId, principalId: p.principalId, actorId: p.actorId, roles: p.roles, active: true })),
    authenticator: {
      async authenticate(token: string) {
        const principalId = byToken.get(token);
        if (!principalId) throw new AuthenticationError();
        return { principalId, provider: "local-persona" };
      },
    },
  };
}
