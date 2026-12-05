import { RegulatoryConflictError } from "../errors.ts";
import type { RegulatoryStore } from "../store/types.ts";
import type { EvidenceEvent, EvidenceEventType } from "../types.ts";
import { sha256Hex } from "../util/text.ts";

/** Tenant used for national/platform events (sources, mappings). */
export const PLATFORM_TENANT = "_platform";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function eventHash(event: Omit<EvidenceEvent, "hash">): string {
  return sha256Hex(canonicalJson(event));
}

/**
 * Append-only, hash-chained audit trail. Each event commits to the previous
 * event's hash, so editing or deleting history is detectable by `verify`.
 * It supports explaining a change during an audit; it does not certify
 * regulatory compliance.
 */
export class EvidenceTrail {
  private readonly store: RegulatoryStore;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(store: RegulatoryStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  record(tenantId: string, type: EvidenceEventType, actorId: string, subjectId: string, data: Record<string, unknown> = {}): Promise<EvidenceEvent> {
    // Serialize per tenant inside this process; the store's CAS covers other writers.
    const previous = this.chains.get(tenantId) ?? Promise.resolve();
    const next = previous.then(() => this.append(tenantId, type, actorId, subjectId, data));
    this.chains.set(tenantId, next.catch(() => undefined));
    return next;
  }

  private async append(tenantId: string, type: EvidenceEventType, actorId: string, subjectId: string, data: Record<string, unknown>) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const last = await this.store.lastEvidence(tenantId);
      const seq = (last?.seq ?? 0) + 1;
      const body: Omit<EvidenceEvent, "hash"> = {
        tenantId,
        seq,
        eventId: `ev-${tenantId}-${seq}`,
        type,
        actorId,
        at: this.now().toISOString(),
        subjectId,
        data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>,
        prevHash: last?.hash ?? "genesis",
      };
      const event: EvidenceEvent = { ...body, hash: eventHash(body) };
      try {
        await this.store.appendEvidence(event);
        return event;
      } catch (failure) {
        if (!(failure instanceof RegulatoryConflictError) || attempt === 2) throw failure;
      }
    }
    throw new RegulatoryConflictError("duplicate", "evidence chain contention");
  }

  async verify(tenantId: string): Promise<{ ok: boolean; count: number; brokenAtSeq: number | null }> {
    const events = (await this.store.listEvidence(tenantId)).sort((a, b) => a.seq - b.seq);
    let prev = "genesis";
    for (const [index, event] of events.entries()) {
      const { hash, ...body } = event;
      if (event.seq !== index + 1 || event.prevHash !== prev || eventHash(body) !== hash) {
        return { ok: false, count: events.length, brokenAtSeq: event.seq };
      }
      prev = hash;
    }
    return { ok: true, count: events.length, brokenAtSeq: null };
  }
}
