import React, { useEffect, useState } from "react";
import type { AgentView } from "../../core/controller.ts";
import { BLOCKED_MODEL_NOTE } from "../../harnesses/opencode/index.ts";
import { accountText } from "../format.ts";
import { Picker, type PickerItem } from "./Picker.tsx";

export const DEFAULT_MODEL_ID = "__default__";

const PROVIDERS: Record<string, string> = {
  openrouter: "OpenRouter", opencode: "OpenCode Zen", openai: "OpenAI", anthropic: "Anthropic", google: "Google",
  ollama: "Ollama (local)", xai: "xAI", "github-copilot": "GitHub Copilot", groq: "Groq", mistral: "Mistral", deepseek: "DeepSeek",
};
const AGENT_PROVIDER: Record<string, string> = { claude: "Anthropic", codex: "OpenAI", grok: "xAI", antigravity: "Google" };

/** How an OpenCode model is paid for, from its provider and OpenCode's logins: "OpenRouter key", "free". */
export function opencodeBilling(modelId: string, accountLabel = ""): string {
  const p = modelId.split("/")[0] ?? "";
  const login = new RegExp(`(?:^|[ :·])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (key|env key|plan login|login)(?! \\(not used\\))`).exec(accountLabel.toLowerCase());
  if (/(^|[-:])free$/.test(modelId)) return "free";
  if (login) return `${PROVIDERS[p] ?? p} ${login[1] === "env key" ? "key" : login[1]}`;
  if (p === "opencode") return "OpenCode Zen";
  if (p === "ollama") return "local";
  return "billing unknown";
}

/** Who serves a model, and through which agent: "Anthropic via Claude Code", "OpenRouter via OpenCode". */
export function modelSource(a: Pick<AgentView, "driverId" | "displayName">, modelId: string): { provider: string; name: string } {
  const slash = modelId.indexOf("/");
  if (a.driverId === "opencode" && slash > 0) {
    const p = modelId.slice(0, slash);
    return { provider: `${PROVIDERS[p] ?? p} via ${a.displayName}`, name: modelId.slice(slash + 1) };
  }
  const p = AGENT_PROVIDER[a.driverId];
  return { provider: p ? `${p} via ${a.displayName}` : a.displayName, name: modelId };
}

/** Row text of a model: its name, then the provider. The id goes in the second line. */
function modelRow(a: Pick<AgentView, "driverId" | "displayName">, m: { id: string; displayName?: string; description?: string }) {
  const src = modelSource(a, m.id);
  const label = m.displayName && m.displayName !== m.id ? m.displayName : src.name;
  return { label, tag: src.provider, detail: [m.description, m.id].filter(Boolean).join(" · "), search: `${label} ${m.id} ${src.provider}` };
}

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
  const models = (p.agent?.models ?? []).filter((m) => !m.description?.includes(BLOCKED_MODEL_NOTE));
  const items: PickerItem[] = [
    // The agent's own "default" row (Claude lists one) replaces Roots' generic one.
    ...(models.some((m) => m.id === "default") ? [] : [{ id: DEFAULT_MODEL_ID, label: "default", tag: "agent's own default", current: !p.currentModelId }]),
    ...models.map((m) => ({
      id: m.id === "default" ? DEFAULT_MODEL_ID : m.id, ...modelRow(p.agent!, m), current: m.id === "default" ? !p.currentModelId || p.currentModelId === "default" : m.id === p.currentModelId,
    })),
  ];
  return (
    <Picker
      filter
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
    if (!a.models.some((m) => m.id === "default")) out.push({ id: `${a.instanceId}${SEP}${DEFAULT_MODEL_ID}`, label: "default", tag: "agent's own default", current: here && !cur?.modelId, search: `${a.displayName} default` });
    for (const m of a.models) {
      if (m.description?.includes(BLOCKED_MODEL_NOTE)) continue;
      out.push({
        id: `${a.instanceId}${SEP}${m.id === "default" ? DEFAULT_MODEL_ID : m.id}`, ...modelRow(a, m), current: here && (m.id === "default" ? !cur?.modelId || cur.modelId === "default" : m.id === cur?.modelId),
      });
    }
  }
  return out;
}

/** Rows of the agent menu: ready agents, and a dim row for each agent still being checked. */
export function agentMenuItems(agents: AgentView[], cur?: { agentId?: string | null; modelId?: string | null }): PickerItem[] {
  const out: PickerItem[] = [];
  for (const a of agents) {
    if (isPending(a)) out.push({ id: `loading${SEP}${a.instanceId}`, label: `checking ${a.displayName}…`, disabled: true });
    else if (isReady(a)) {
      const here = a.instanceId === cur?.agentId;
      out.push({ id: a.instanceId, label: a.displayName, current: here, tag: [here ? cur?.modelId : undefined, accountText(a.auth)].filter(Boolean).join(" · ") || undefined });
    }
  }
  return out;
}

/** Agent menu first. Enter opens that agent's models; Esc there goes back. Typing in the agent menu also finds models. */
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
  const [agentId, setAgentId] = useState<string>();
  useEffect(() => { for (const a of p.agents) p.probe(a.instanceId).catch(() => {}); }, []);
  const cur = { agentId: p.currentAgentId, modelId: p.currentModelId };
  const pick = (i: PickerItem) => { const [a, m] = i.id.split(SEP) as [string, string]; p.onSelect(a, m === DEFAULT_MODEL_ID ? undefined : m); };
  const agent = agentId ? p.agents.find((a) => a.instanceId === agentId) : undefined;
  if (agent) {
    return (
      <Picker
        key="models"
        title={`Model for ${agent.displayName}`}
        subtitle={agent.instanceId === p.currentAgentId ? switchNote(agent) : "Choosing a model switches to this agent."}
        filter
        items={allModelItems([agent], cur).filter((i) => !i.header)}
        onSelect={pick}
        onCancel={() => setAgentId(undefined)}
        isActive={p.isActive}
      />
    );
  }
  return (
    <Picker
      key="agents"
      title="Model"
      subtitle="Choose an agent, then a model. Type to find an agent or a model."
      filter
      items={agentMenuItems(p.agents, cur)}
      fallback={allModelItems(p.agents, cur)}
      onSelect={(i) => (i.id.includes(SEP) ? pick(i) : setAgentId(i.id))}
      onCancel={p.onCancel}
      isActive={p.isActive}
    />
  );
}
