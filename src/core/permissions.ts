import type { AgentAdapter, AgentEvent } from "./types.ts";

type Requested = Extract<AgentEvent, { type: "permission.requested" }>;

/**
 * Sentinel "option id" meaning: answer the ACP permission request with outcome `cancelled`.
 * Never an id of a real option, so an auto-deny can never pick (and thereby grant or reject)
 * a real agent option by accident.
 * Matches the harness adapters (ACP PERMISSION_CANCEL, Claude). If an adapter
 * exposes `cancelPermission(requestId)`, that is preferred (see `answerCancelled`); otherwise
 * the adapter receives this sentinel via `respondToPermission`.
 */
export const PERMISSION_CANCELLED = "__cancel__";

type CancelCapable = AgentAdapter & { cancelPermission?: (requestId: string) => Promise<void> };

async function answerCancelled(adapter: AgentAdapter, requestId: string): Promise<void> {
  const a = adapter as CancelCapable;
  if (typeof a.cancelPermission === "function") return a.cancelPermission(requestId);
  await adapter.respondToPermission?.(requestId, PERMISSION_CANCELLED);
}

/** Tracks pending permission requests in arrival order. Never auto-approves or auto-selects; only cancels. */
export class PermissionCoordinator {
  private pending = new Map<string, { adapter: AgentAdapter; event: Requested }>();

  track(adapter: AgentAdapter, e: Requested) { this.pending.set(e.requestId, { adapter, event: e }); }
  get(requestId: string): Requested | undefined { return this.pending.get(requestId)?.event; }
  /** Pending requests, oldest first. */
  list(): Requested[] { return [...this.pending.values()].map((p) => p.event); }
  has(requestId: string) { return this.pending.has(requestId); }

  /** Forget a request the agent already resolved itself. */
  drop(requestId: string) { this.pending.delete(requestId); }

  /** `optionId` is a real option id, or PERMISSION_CANCELLED to answer with the cancelled outcome. */
  async resolve(requestId: string, optionId: string): Promise<void> {
    const p = this.pending.get(requestId);
    if (!p) throw new Error(`No pending permission request "${requestId}"`);
    const cancel = optionId === PERMISSION_CANCELLED;
    if (!cancel && !p.event.options.some((o) => o.id === optionId)) throw new Error(`Unknown option "${optionId}" for request "${requestId}"`);
    if (!cancel && !p.adapter.respondToPermission) throw new Error("Adapter cannot respond to permissions");
    this.pending.delete(requestId);
    try {
      if (cancel) await answerCancelled(p.adapter, requestId);
      else await p.adapter.respondToPermission!(requestId, optionId);
    } catch (e) {
      this.pending.set(requestId, p); // let the user retry
      throw e;
    }
  }

  /** On cancel / turn end: answer everything pending with the cancelled outcome. Returns resolved ids. */
  async cancelAll(): Promise<string[]> {
    const entries = [...this.pending.entries()];
    this.pending.clear();
    for (const [id, p] of entries) {
      try { await answerCancelled(p.adapter, id); } catch { /* adapter already gone */ }
    }
    return entries.map(([id]) => id);
  }
}
