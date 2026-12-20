import React, { useEffect } from "react";
import type { AgentView } from "../../core/controller.ts";
import { BLOCKED_MODEL_NOTE } from "../../harnesses/opencode/index.ts";
import { Picker, type PickerItem } from "./Picker.tsx";

export const DEFAULT_MODEL_ID = "__default__";

export function switchNote(agent: AgentView | undefined): string {
  const c = agent?.capabilities;
  if (!c) return "Model switching support unknown.";
  if (!c.modelSwitch) return "This agent does not support choosing a model.";
  return c.modelSwitchMidSession
    ? "Switching mid-session is supported: applies immediately."
    : "Switching mid-session is not supported: applies to the next native session for this agent.";
}

/** Models of an agent from AgentView.models, plus a "default" option. */
export function ModelPicker(p: {
  agent: AgentView | undefined;
  currentModelId?: string | null;
  title?: string;
  /** Called with undefined for "default". */
  onSelect: (modelId: string | undefined) => void;
  onCancel: () => void;
  isActive?: boolean;
}) {
  const models = p.agent?.models ?? [];
  const items: PickerItem[] = [
    { id: DEFAULT_MODEL_ID, label: "default", tag: "agent's own default", current: !p.currentModelId },
    ...models.map((m) => ({
      id: m.id, label: m.displayName || m.id, tag: m.displayName && m.displayName !== m.id ? m.id : undefined,
      detail: m.description, current: m.id === p.currentModelId,
    })),
  ];
  return (
    <Picker
      title={p.title ?? `Model for ${p.agent?.displayName ?? "agent"}`}
      subtitle={switchNote(p.agent)}
      items={items}
      onSelect={(i) => p.onSelect(i.id === DEFAULT_MODEL_ID ? undefined : i.id)}
      onCancel={p.onCancel}
      isActive={p.isActive}
    />
  );
}

const SEP = "\u0000";
const isReady = (a: AgentView) => a.allowed && !!a.availability?.installed && !!a.auth?.ready;
const isPending = (a: AgentView) => a.allowed && !!a.availability?.installed && !a.auth && !a.error;

/** Grouped rows for every ready agent. Agents still being checked get a dim row. */
export function allModelItems(agents: AgentView[], cur?: { agentId?: string | null; modelId?: string | null }): PickerItem[] {
  const out: PickerItem[] = [];
  for (const a of agents) {
    if (isPending(a)) { out.push({ id: `loading${SEP}${a.instanceId}`, label: `checking ${a.displayName}…`, disabled: true }); continue; }
    if (!isReady(a)) continue;
    const here = a.instanceId === cur?.agentId;
    out.push({ id: `head${SEP}${a.instanceId}`, label: a.displayName, header: true, disabled: true });
    out.push({ id: `${a.instanceId}${SEP}${DEFAULT_MODEL_ID}`, label: "default", tag: "agent's own default", current: here && !cur?.modelId, search: `${a.displayName} default` });
    for (const m of a.models) {
      if (m.description?.includes(BLOCKED_MODEL_NOTE)) continue;
      out.push({
        id: `${a.instanceId}${SEP}${m.id}`, label: m.displayName || m.id, tag: m.displayName && m.displayName !== m.id ? m.id : undefined,
        detail: m.description, current: here && m.id === cur?.modelId, search: `${a.displayName} ${m.id} ${m.displayName ?? ""}`,
      });
    }
  }
  return out;
}

/** Models of every ready agent in one filterable list. Agents that are not probed yet are probed on open. */
export function AllModelsPicker(p: {
  agents: AgentView[];
  currentAgentId?: string | null;
  currentModelId?: string | null;
  probe: (instanceId: string) => Promise<unknown>;
  /** modelId is undefined for "default". */
  onSelect: (agentId: string, modelId: string | undefined) => void;
  onCancel: () => void;
  isActive?: boolean;
}) {
  useEffect(() => { for (const a of p.agents) if (isPending(a)) p.probe(a.instanceId).catch(() => {}); }, []);
  return (
    <Picker
      title="Model"
      subtitle="Models of every ready agent. Choosing another agent's model switches agent."
      filter
      items={allModelItems(p.agents, { agentId: p.currentAgentId, modelId: p.currentModelId })}
      onSelect={(i) => { const [a, m] = i.id.split(SEP) as [string, string]; p.onSelect(a, m === DEFAULT_MODEL_ID ? undefined : m); }}
      onCancel={p.onCancel}
      isActive={p.isActive}
    />
  );
}
