import React, { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Box, Text, useApp } from "ink";
import type { RootsController } from "../core/controller.ts";
import { ActiveStreamingResponse } from "./components/ActiveStreamingResponse.tsx";
import { AgentPicker } from "./components/AgentPicker.tsx";
import { ConfirmPrompt } from "./components/ConfirmPrompt.tsx";
import { ErrorNotice } from "./components/ErrorNotice.tsx";
import { ModelPicker } from "./components/ModelPicker.tsx";
import { PermissionPrompt } from "./components/PermissionPrompt.tsx";
import { Picker } from "./components/Picker.tsx";
import { PromptComposer } from "./components/PromptComposer.tsx";
import { StatusFooter } from "./components/StatusFooter.tsx";
import { Transcript } from "./components/Transcript.tsx";
import { agentBilling, agentName, cwdName, findAgent, relTime } from "./format.ts";
import { useController } from "./hooks.ts";
import { parseSlash } from "./slash.ts";
import { authItems, chooseAuth, runSlash, type Overlay, type SlashCtx } from "./slashHandlers.ts";
import { TranscriptStore, type Tone } from "./transcript.ts";

export interface AppProps {
  controller: RootsController;
  cwd: string;
  dataDir: string;
  dbPath: string;
  initial?: { continue?: boolean; resume?: string; agent?: string; model?: string };
  /** Approved startup image was already printed above the app. */
  imagePrinted?: boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App({ controller: ctl, cwd, dataDir, dbPath, initial, imagePrinted }: AppProps) {
  const { exit } = useApp();
  const { state, reasoning } = useController(ctl);
  const store = useRef<TranscriptStore>(new TranscriptStore({ imagePrinted })).current;
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const [ready, setReady] = useState(false);
  const [overlay, setOverlay] = useState<Overlay | undefined>();
  const history = useRef<string[]>([]).current;

  const say = useCallback((text: string, tone: Tone = "info") => { store.notice(text, tone); bump(); }, [store]);

  // Startup: pick/create the session before the first banner is committed.
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        if (!ctl.getState().session) {
          if (initial?.resume) await ctl.resumeSession(initial.resume);
          else if (initial?.continue) (await ctl.resumeLatest(cwd)) ?? (await ctl.newSession(cwd));
          else await ctl.newSession(cwd);
          if (initial?.agent) await ctl.switchAgent(initial.agent, initial.model);
          else if (initial?.model) await ctl.setModel(initial.model);
        }
      } catch (e) {
        if (!dead) say(errText(e), "error");
      }
      if (!dead) setReady(true);
    })();
    return () => { dead = true; };
  }, []);

  // Probe auth + models only for the active agent (never for all of them).
  const activeId = state.session?.activeInstanceId;
  useEffect(() => {
    if (ready && activeId) ctl.probeAgent(activeId).catch(() => {});
  }, [ready, activeId]);

  if (ready) store.sync(state, cwd);

  const ctx: SlashCtx = {
    ctl, cwd, dataDir, dbPath, say,
    open: setOverlay,
    clear: () => {
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
      store.clear(ctl.getState(), cwd);
      bump();
    },
    exit: () => exit(),
  };

  const submit = (text: string) => {
    history.push(text);
    if (text.startsWith("/") && parseSlash(text)) {
      runSlash(ctx, text).catch((e) => say(errText(e), "error"));
    } else {
      ctl.send(text).catch((e) => say(errText(e), "error"));
    }
  };

  const sess = state.session;
  const turn = state.activeTurn;
  const perm = turn?.permission;
  const agent = findAgent(state, sess?.activeInstanceId);
  const close = () => setOverlay(undefined);

  const doSwitch = async (agentId: string, modelId?: string) => {
    close();
    const ok = await ctl.switchAgent(agentId, modelId);
    if (ok) say(`Switched to ${agentName(ctl.getState(), agentId)}${modelId ? ` (${modelId})` : ""}. Context will be handed off on your next message.`, "dim");
  };

  let overlayEl: React.ReactNode = null;
  if (overlay?.kind === "agent") {
    overlayEl = (
      <AgentPicker
        agents={state.agents}
        currentId={sess?.activeInstanceId}
        onCancel={close}
        onSelect={(id) => {
          // Auth/models are probed lazily, only for the agent the user picked.
          ctl.probeAgent(id)
            .then((a) => { if (a?.models.length) setOverlay({ kind: "model", agentId: id, switchAgent: true }); else return doSwitch(id); })
            .catch((e) => say(errText(e), "error"));
        }}
      />
    );
  } else if (overlay?.kind === "model") {
    const a = findAgent(state, overlay.agentId);
    overlayEl = (
      <ModelPicker
        agent={a}
        currentModelId={overlay.agentId === sess?.activeInstanceId ? sess?.activeModelId : undefined}
        onCancel={close}
        onSelect={(modelId) => {
          if (overlay.switchAgent) void doSwitch(overlay.agentId, modelId);
          else {
            close();
            if (modelId) ctl.setModel(modelId).then(() => say(`Model set to ${modelId}.`, "dim")).catch((e) => say(errText(e), "error"));
            else ctl.clearModel().then(() => say("Model reset to the agent's default.", "dim")).catch((e) => say(errText(e), "error"));
          }
        }}
      />
    );
  } else if (overlay?.kind === "resume") {
    const rows = ctl.listSessions(cwd);
    overlayEl = rows.length ? (
      <Picker
        title="Resume a session"
        subtitle={cwd}
        items={rows.slice(0, 30).map((r) => ({ id: r.id, label: r.title, tag: `${relTime(r.updatedAt)} · ${r.id.slice(0, 8)}`, current: r.id === sess?.id }))}
        onCancel={close}
        onSelect={(it) => { close(); ctl.resumeSession(it.id).catch((e) => say(errText(e), "error")); }}
      />
    ) : null;
  } else if (overlay?.kind === "auth") {
    const id = overlay.instanceId;
    overlayEl = (
      <Picker
        title={`Auth method for ${agentName(state, id)}`}
        subtitle="Changing billing mode needs an explicit confirmation."
        items={authItems(ctl, id)}
        onCancel={close}
        describe={(it) => it.disabled && it.tag?.includes("opt-in") ? `Opt in from a shell: roots auth optin ${id} ${it.id}` : undefined}
        onSelect={(it) => { close(); void chooseAuth({ ...ctx, open: setOverlay }, id, it.id); }}
      />
    );
  } else if (overlay?.kind === "confirm") {
    const o = overlay;
    overlayEl = <ConfirmPrompt message={o.message} onAnswer={(yes) => { close(); if (yes) void o.onYes(); else say("Cancelled.", "dim"); }} />;
  }

  return (
    <Box flexDirection="column">
      <Transcript items={store.items} epoch={store.epoch} />
      {turn && <ActiveStreamingResponse turn={turn} reasoning={reasoning} />}
      {state.error && !state.busy ? <ErrorNotice message={state.error} /> : null}
      {perm && (
        <PermissionPrompt
          key={perm.requestId}
          request={perm}
          queued={(turn?.permissions.length ?? 1) - 1}
          onRespond={(optionId) => { ctl.respondToPermission(perm.requestId, optionId).catch((e) => say(errText(e), "error")); }}
          onCancel={() => { ctl.cancel().catch((e) => say(errText(e), "error")); }}
        />
      )}
      {overlayEl}
      {ready && (
        <Box display={overlay || perm ? "none" : "flex"} flexDirection="column" marginTop={1}>
          <PromptComposer
            busy={state.busy}
            active={!overlay && !perm}
            history={history}
            onSubmit={submit}
            onInterrupt={() => { void ctl.cancel(); }}
            onExit={() => exit()}
          />
        </Box>
      )}
      {sess && (
        <StatusFooter
          agent={agentName(state, sess.activeInstanceId)}
          model={sess.activeModelId ?? "default"}
          billing={agentBilling(agent)}
          cwd={cwdName(sess.projectPath)}
          title={sess.title}
          busy={state.busy}
        />
      )}
    </Box>
  );
}
