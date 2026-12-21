import React from "react";
import { Box, Text, useWindowSize } from "ink";
import { theme } from "../theme.ts";
import type { AccessLevel, ExecutionMode, LimitWindow } from "../../core/types.ts";
import { compactNumber } from "../../core/usage.ts";
import { billingLabel, truncate } from "../format.ts";

export interface FooterProps {
  agent: string;
  model: string;
  /** Model id, to pick a model's own limit window. */
  modelId?: string;
  effort?: string;
  /** Who serves the model, e.g. "Anthropic" or "OpenRouter". */
  provider?: string;
  /** Plan or billing, e.g. "Max plan". Falls back to the billing mode. */
  plan?: string;
  billing: ExecutionMode;
  cwd: string;
  title: string;
  busy: boolean;
  hint?: string;
  access?: AccessLevel;
  context?: { tokens: number; window?: number };
  /** Last plan limits the agent reported. */
  limits?: LimitWindow[];
  /** When the agent last reported the limits (ms). Old values are marked with their age. */
  limitsAt?: number;
  branch?: string | null;
  /** Sessions that work or wait in the background. */
  background?: number;
}

const BAR = 10;
/** "▰▰▱▱▱▱▱▱▱▱ 23% · 46k/200k" */
export function contextText(c: { tokens: number; window?: number }): { text: string; pct?: number } {
  if (!c.window) return { text: `context ${compactNumber(c.tokens)}` };
  const pct = Math.min(100, Math.round((c.tokens / c.window) * 100));
  const fill = Math.min(BAR, Math.round(pct / (100 / BAR)));
  return { text: `${"▰".repeat(fill)}${"▱".repeat(BAR - fill)} ${pct}% · ${compactNumber(c.tokens)}/${compactNumber(c.window)}`, pct };
}

const ago = (ms: number) => ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`;
const short = (l: string) => /^5\s*h/i.test(l) ? "5h" : /week/i.test(l) ? "week" : l.toLowerCase();
/** Account-wide windows, plus a model's own window only while that model is chosen ("week opus 12%"). */
export function limitsText(w: LimitWindow[], model?: string): string {
  const m = (model ?? "").toLowerCase();
  return w.filter((x) => !x.model || (m && (m.includes(x.model.toLowerCase()) || x.model.toLowerCase().includes(m))))
    .map((x) => `${short(x.label)}${x.model ? ` ${x.model}` : ""} ${Math.round(x.usedPercent)}%`).join(" · ");
}

/** Two lines: what answers (agent, model, plan, context, limits), then where (access, folder, session). */
export function StatusFooter(p: FooterProps) {
  const { columns } = useWindowSize();
  const ctx = p.context ? contextText(p.context) : undefined;
  // A window past its reset time no longer says anything true, so it is left out.
  const now = Date.now();
  const live = (p.limits ?? []).filter((w) => !w.resetsAt || w.resetsAt > now);
  const age = p.limitsAt ? now - p.limitsAt : 0;
  const lim = live.length ? limitsText(live, p.modelId ?? p.model) + (age > 15 * 60_000 ? ` (${ago(age)} ago)` : "") : "";
  const top = [p.agent, p.provider ? `${p.model} (${p.provider})` : p.model, ...(p.effort ? [`effort: ${p.effort}`] : []), p.plan ?? billingLabel(p.billing), ...(lim ? [lim] : [])].join(" · ");
  const bottom = [
    ...(p.access === "full" ? ["FULL ACCESS"] : p.access ? [`access: ${p.access}`] : []),
    p.branch ? `${p.cwd} (${p.branch})` : p.cwd, p.title,
    ...(p.background ? [`${p.background} in background`] : []),
  ].join(" · ");
  const tail = p.hint ?? (p.busy ? "esc to interrupt" : "");
  const room = (extra: number) => Math.max(10, columns - extra - 1);
  const ctxLen = ctx ? ctx.text.length + 3 : 0;
  const warn = (ctx?.pct ?? 0) >= 80;
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text dimColor>{truncate(top, room(ctxLen))}</Text>
        {ctx ? <Text dimColor={!warn} color={warn ? theme().warn : undefined}>{" · "}{ctx.text}</Text> : null}
      </Text>
      <Text dimColor={p.access !== "full"} color={p.access === "full" ? theme().warn : undefined} wrap="truncate-end">
        {truncate(bottom, room(tail ? tail.length + 3 : 0))}{tail ? ` · ${tail}` : ""}
      </Text>
    </Box>
  );
}
