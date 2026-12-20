import React from "react";
import { Text, useWindowSize } from "ink";
import { theme } from "../theme.ts";
import type { AccessLevel, ExecutionMode } from "../../core/types.ts";
import { compactNumber } from "../../core/usage.ts";
import { billingLabel, truncate } from "../format.ts";

export interface FooterProps {
  agent: string;
  model: string;
  billing: ExecutionMode;
  cwd: string;
  title: string;
  busy: boolean;
  hint?: string;
  access?: AccessLevel;
  context?: { tokens: number; window?: number };
  branch?: string | null;
  /** Sessions that work or wait in the background. */
  background?: number;
}

export function StatusFooter(p: FooterProps) {
  const { columns } = useWindowSize();
  const parts = [
    ...(p.access === "full" ? ["FULL ACCESS"] : p.access ? [`access: ${p.access}`] : []),
    p.agent, p.model, billingLabel(p.billing),
    ...(p.context ? [p.context.window ? `context ${Math.min(100, Math.round((p.context.tokens / p.context.window) * 100))}%` : `context ${compactNumber(p.context.tokens)}`] : []),
    ...(p.background ? [`${p.background} in background`] : []),
    p.branch ? `${p.cwd} (${p.branch})` : p.cwd, p.title,
  ];
  const tail = p.hint ?? (p.busy ? "esc to interrupt" : "");
  const room = Math.max(10, columns - (tail ? tail.length + 3 : 0) - 1);
  const line = truncate(parts.join(" · "), room);
  return <Text dimColor={p.access !== "full"} color={p.access === "full" ? theme().warn : undefined} wrap="truncate-end">{line}{tail ? ` · ${tail}` : ""}</Text>;
}
