import React, { useEffect, useState } from "react";
import type { AgentView } from "../../core/controller.ts";
import { loginRow } from "../login.ts";
import { Picker, type PickerItem } from "./Picker.tsx";

/** One row per agent: its name, then whether it is signed in, or what is missing. */
export function loginItems(agents: AgentView[], checking: ReadonlySet<string> = new Set()): PickerItem[] {
  return agents.map((a) => {
    const r = loginRow(a);
    if (checking.has(a.instanceId)) return { id: a.instanceId, label: `checking ${a.displayName}…`, disabled: true, search: a.displayName };
    return { id: a.instanceId, label: a.displayName, tag: r.text, detail: r.detail, disabled: !r.run, search: a.displayName };
  });
}

/** Menu of agents. Enter runs the agent's own sign-in command (onRun) and shows its result. */
export function LoginPicker(p: {
  agents: AgentView[];
  probe: (instanceId: string) => Promise<unknown>;
  /** Runs the sign-in and checks the agent again. Resolves with a line about the new state. */
  onRun: (instanceId: string) => Promise<string>;
  onCancel: () => void;
}) {
  const [checking, setChecking] = useState<ReadonlySet<string>>(() => new Set(p.agents.filter((a) => a.allowed && (!a.availability || (a.availability.installed && !a.auth))).map((a) => a.instanceId)));
  const [note, setNote] = useState<string>();
  const done = (id: string) => setChecking((s) => { const n = new Set(s); n.delete(id); return n; });
  useEffect(() => { for (const a of p.agents) p.probe(a.instanceId).catch(() => {}).finally(() => done(a.instanceId)); }, []);
  const run = (id: string) => {
    setChecking((s) => new Set(s).add(id));
    p.onRun(id).then(setNote, (e) => setNote(e instanceof Error ? e.message : String(e))).finally(() => done(id));
  };
  return (
    <Picker
      key="login"
      filter
      title="Sign in"
      subtitle={note ?? "Enter runs the agent's own sign-in command here. Roots never sees what you type."}
      items={loginItems(p.agents, checking)}
      onSelect={(i) => run(i.id)}
      onCancel={p.onCancel}
    />
  );
}
