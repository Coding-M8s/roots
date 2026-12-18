import React from "react";
import type { AgentView } from "../../core/controller.ts";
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
