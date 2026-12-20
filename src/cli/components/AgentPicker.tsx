import React from "react";
import type { AgentView } from "../../core/controller.ts";
import { accountText, agentBilling, agentStatus, billingLabel } from "../format.ts";
import { Picker, type PickerItem } from "./Picker.tsx";

export function agentItems(agents: AgentView[], currentId?: string | null): PickerItem[] {
  return agents.map((a) => {
    const st = agentStatus(a);
    const v0 = a.availability?.version;
    const ver = a.availability?.installed && v0 ? ` ${/^\d/.test(v0) ? "v" : ""}${v0.length > 24 ? v0.slice(0, 23) + "…" : v0}` : "";
    return {
      id: a.instanceId,
      label: a.displayName,
      current: a.instanceId === currentId,
      disabled: !st.selectable,
      tag: `${billingLabel(agentBilling(a))} · ${st.text}${ver}${accountText(a.auth) ? ` · ${accountText(a.auth)}` : ""}`,
      detail: !st.selectable ? `blocked: ${st.reason}` : st.reason && st.text !== "ready" ? st.reason : undefined,
    };
  });
}

/** Agents with installed/auth/billing status. Blocked agents are dimmed and unselectable. */
export function AgentPicker(p: {
  agents: AgentView[];
  currentId?: string | null;
  onSelect: (instanceId: string) => void;
  onCancel: () => void;
  isActive?: boolean;
}) {
  return (
    <Picker
      filter
      title="Switch agent"
      subtitle="Context is handed off to the new agent on your next message."
      items={agentItems(p.agents, p.currentId)}
      onSelect={(i) => p.onSelect(i.id)}
      onCancel={p.onCancel}
      isActive={p.isActive}
    />
  );
}
