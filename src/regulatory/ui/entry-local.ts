import { mountRegulatoryApp, type PersonaOption } from "./app.ts";
import { RegulatoryHttpClient } from "./client.ts";

/**
 * Entry of the local verification server (scripts/regulatory-server.ts).
 * Personas and their per-start tokens come from the loopback-only
 * `/local/personas` endpoint; the token stays in memory.
 */
interface LocalPersonaPayload extends PersonaOption {
  /** The office tenant, or `_platform` for the national-rule reviewer. */
  tenantId: string;
  token: string;
}

const root = document.getElementById("app");
if (root) {
  const response = await fetch("/local/personas", { cache: "no-store", credentials: "omit" });
  const { tenantId, personas } = (await response.json()) as { tenantId: string; personas: LocalPersonaPayload[] };
  let current = sessionStorage.getItem("rp-persona") ?? personas[0]?.id ?? null;
  if (!personas.some((p) => p.id === current)) current = personas[0]?.id ?? null;
  const persona = () => personas.find((p) => p.id === current);
  const client = new RegulatoryHttpClient({ tenantId: () => persona()?.tenantId ?? tenantId, token: () => persona()?.token ?? null });
  const app = mountRegulatoryApp(root, {
    client,
    personas: personas.map(({ id, label, roleLabel }) => ({ id, label, roleLabel })),
    currentPersona: () => current,
    onPersonaChange: (id) => {
      current = id;
      // Only the persona id is kept (never the token).
      sessionStorage.setItem("rp-persona", id);
      void app.render();
    },
  });
}
