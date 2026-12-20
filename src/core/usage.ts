import type { Repos } from "../storage/repositories.ts";

export interface UsageTotals { turns: number; input: number; cached: number; output: number; cost: number; /** Turns whose agent reported a price. */ priced: number }
export type UsageGroup = "agent" | "project" | "day";

const zero = (): UsageTotals => ({ turns: 0, input: 0, cached: 0, output: 0, cost: 0, priced: 0 });
export const localDay = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

/**
 * Totals per group. An agent may report usage several times in one turn, each time with the turn's latest
 * numbers, so only the last report of a turn counts.
 */
export function usageTotals(repos: Repos, since: number, by: UsageGroup, sessionId?: string): { key: string; totals: UsageTotals }[] {
  const last = new Map<string, { key: string; p: Record<string, unknown> }>();
  let n = 0;
  for (const r of repos.events.usageSince(since, sessionId)) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(r.payloadJson); } catch { continue; }
    const id = r.turnId ?? `row${n++}`;
    last.set(id, { key: by === "agent" ? (r.instanceId ?? "?") : by === "project" ? (r.homePath ?? r.projectPath) : localDay(r.ts), p: { ...last.get(id)?.p, ...p } });
  }
  const out = new Map<string, UsageTotals>();
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  for (const { key, p } of last.values()) {
    const t = out.get(key) ?? zero();
    t.turns++;
    t.input += num(p.inputTokens); t.cached += num(p.cachedInputTokens); t.output += num(p.outputTokens);
    if (typeof p.costUsd === "number") { t.cost += num(p.costUsd); t.priced++; }
    out.set(key, t);
  }
  return [...out].map(([key, totals]) => ({ key, totals })).sort((a, b) => (by === "day" ? a.key.localeCompare(b.key) : b.totals.input + b.totals.output - a.totals.input - a.totals.output));
}

export const compactNumber = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

/** "24h", "7d", "30d", "90d" -> ms. */
export function parsePeriod(text: string): number | undefined {
  const m = /^(\d{1,4})\s*(m|h|d|w)$/.exec(text.trim().toLowerCase());
  if (!m || m[1] === "0") return undefined;
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as "m" | "h" | "d" | "w"];
}
