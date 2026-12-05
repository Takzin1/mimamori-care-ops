import type { StaffRole, TenantMembership } from "../../access/types.ts";
import { AuthenticationError, type PrincipalAuthenticator } from "../../identity/types.ts";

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
  token: string;
}

const DEFINITIONS: Array<Omit<LocalPersona, "token">> = [
  { principalId: "local-staff", actorId: "jimu-tanto-kakuu", label: "事務担当（架空）", roleLabel: "書類の準備・入力", roles: ["dispatcher"] },
  { principalId: "local-manager", actorId: "kanrisha-kakuu", label: "管理者（架空）", roleLabel: "承認・反映", roles: ["supervisor"] },
  { principalId: "local-auditor", actorId: "kansa-tanto-kakuu", label: "監査担当（架空）", roleLabel: "閲覧のみ", roles: ["auditor"] },
];

export function createLocalPersonas(
  randomToken: () => string,
  tenantId: string = LOCAL_TENANT,
): { personas: LocalPersona[]; memberships: TenantMembership[]; authenticator: PrincipalAuthenticator } {
  const personas = DEFINITIONS.map((d) => ({ ...d, token: randomToken() }));
  const byToken = new Map(personas.map((p) => [p.token, p.principalId]));
  return {
    personas,
    memberships: personas.map((p) => ({ tenantId, principalId: p.principalId, actorId: p.actorId, roles: p.roles, active: true })),
    authenticator: {
      async authenticate(token: string) {
        const principalId = byToken.get(token);
        if (!principalId) throw new AuthenticationError();
        return { principalId, provider: "local-persona" };
      },
    },
  };
}
