import { homedir } from "node:os";
import { basename } from "node:path";
import type { AgentView, ControllerState } from "../core/controller.ts";
import type { ExecutionMode } from "../core/types.ts";

export const BILLING_LABEL: Record<ExecutionMode, string> = {
  subscription: "subscription",
  api_key: "api key",
  local: "local",
  other: "other",
  unknown: "unknown",
};

export const billingLabel = (m: ExecutionMode | undefined) => `[${BILLING_LABEL[m ?? "unknown"]}]`;

export function agentBilling(a: AgentView | undefined): ExecutionMode {
  return a?.auth?.mode ?? "unknown";
}

const tilde = (p: string) => { const h = homedir(); return p === h ? "~" : p.startsWith(h + "/") ? "~" + p.slice(h.length) : p; };

/** Plain text for the account of an agent, or "" when it reports none. Screen only. */
export function accountText(auth: { account?: { label?: string; folder?: string } } | undefined): string {
  const c = auth?.account;
  return [c?.label, c?.folder ? tilde(c.folder) : undefined].filter(Boolean).map((s) => printable(s!)).join(" · ");
}

export function findAgent(state: ControllerState, id: string | null | undefined): AgentView | undefined {
  return id ? state.agents.find((a) => a.instanceId === id) : undefined;
}

export function agentName(state: ControllerState, id: string | null | undefined): string {
  if (!id) return "no agent";
  return findAgent(state, id)?.displayName ?? id;
}

export const cwdName = (p: string) => basename(p) || p;

export type AgentStatus = { selectable: boolean; text: string; reason?: string };

/** One-line availability summary used by pickers and `roots agents`. */
export function agentStatus(a: AgentView): AgentStatus {
  if (!a.allowed) return { selectable: false, text: "blocked", reason: a.blockedReason };
  if (a.error) return { selectable: true, text: "error", reason: a.error };
  if (a.availability && !a.availability.installed) return { selectable: true, text: "not installed", reason: a.availability.error };
  if (a.auth && !a.auth.ready) return { selectable: true, text: "not signed in", reason: a.auth.detail };
  return { selectable: true, text: "ready" };
}

export function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s;
}

/** Plain table renderer (no ANSI) for non-interactive commands. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}

export function relTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Text from files, agents or Git made safe for one terminal line: no control or direction-changing characters, tabs as spaces. */
export function printable(s: string): string {
  return s.replace(/\t/g, "  ").replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "�");
}

/** "in 3h", for times ahead. */
export function untilTime(ts: number, now = Date.now()): string {
  const m = Math.round((ts - now) / 60_000);
  return m <= 0 ? "now" : m < 60 ? `in ${m}m` : m < 1440 ? `in ${Math.round(m / 60)}h` : `in ${Math.round(m / 1440)}d`;
}
