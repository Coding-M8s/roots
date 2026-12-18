import React from "react";
import { Text, useWindowSize } from "ink";
import type { ExecutionMode } from "../../core/types.ts";
import { billingLabel, truncate } from "../format.ts";

export interface FooterProps {
  agent: string;
  model: string;
  billing: ExecutionMode;
  cwd: string;
  title: string;
  busy: boolean;
  hint?: string;
}

export function StatusFooter(p: FooterProps) {
  const { columns } = useWindowSize();
  const parts = [p.agent, p.model, billingLabel(p.billing), p.cwd, p.title];
  const tail = p.hint ?? (p.busy ? "esc to interrupt" : "");
  const room = Math.max(10, columns - (tail ? tail.length + 3 : 0) - 1);
  const line = truncate(parts.join(" · "), room);
  return <Text dimColor wrap="truncate-end">{line}{tail ? ` · ${tail}` : ""}</Text>;
}
