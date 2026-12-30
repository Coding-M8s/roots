import React, { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Box, Text, useApp } from "ink";
import type { AgentView, RootsController } from "../core/controller.ts";
import { attachPaste, discardPaste, droppedImage, clipboardImage, mentionedFiles, type PasteAttachment } from "../core/attachments.ts";
import { git } from "../core/git.ts";
import { SessionPool } from "../core/pool.ts";
import { runCommand } from "../core/project.ts";
import type { Attachment } from "../core/types.ts";
import { Automation } from "./automation.ts";
import { DiffView, commentsToPrompt } from "./components/DiffView.tsx";
import { QuestionPrompt } from "./components/QuestionPrompt.tsx";
import { ActiveStreamingResponse } from "./components/ActiveStreamingResponse.tsx";
import { AgentPicker } from "./components/AgentPicker.tsx";
import { ConfirmPrompt } from "./components/ConfirmPrompt.tsx";
import { ErrorNotice } from "./components/ErrorNotice.tsx";
import { AllModelsPicker, ModelPicker, modelSource, opencodeBilling } from "./components/ModelPicker.tsx";
import { PermissionPrompt } from "./components/PermissionPrompt.tsx";
import { Picker } from "./components/Picker.tsx";
import { PromptComposer } from "./components/PromptComposer.tsx";
import { StatusFooter } from "./components/StatusFooter.tsx";
import { Transcript } from "./components/Transcript.tsx";
import { accountText, agentBilling, agentName, cwdName, findAgent, printable } from "./format.ts";
import { useController } from "./hooks.ts";
import { parseSlash } from "./slash.ts";
import { commandEnv } from "./theme.ts";
import { LoginPicker } from "./components/LoginPicker.tsx";
import { signInAgent } from "./login.ts";
import { PROBE_FRESH_MS, authItems, chooseAuth, runSlash, type Overlay, type SlashCtx } from "./slashHandlers.ts";
import { TranscriptStore, type Tone } from "./transcript.ts";
import { recentToolOutputs, toolDisplay } from "./toolDisplay.ts";
import { ToolOutputView } from "./components/ToolOutputView.tsx";
import { editPrompt } from "./promptEditor.ts";
import { KEY_BINDINGS_PREF, KeyBindingsContext, keyLabel, readBindings } from "./keyBindings.ts";
import { notifyMode, type TerminalNotifications } from "./terminalNotifications.ts";

export interface AppProps {
  controller: RootsController;
  /** Given by the CLI so it can stop every session on exit; built here when absent. */
  pool?: SessionPool;
  /** Run schedules and watch pull requests. Off in tests. */
  automation?: boolean;
  cwd: string;
  dataDir: string;
  dbPath: string;
  initial?: { continue?: boolean; resume?: string; agent?: string; model?: string };
  /** Approved startup image was already printed above the app. */
  imagePrinted?: boolean;
  terminal?: TerminalNotifications;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const FILE_LIST_MS = 10_000;
const OUTPUT_ROWS = 8;
const OUTPUT_KEPT = 12_000;
interface ProjectRun { name: string; output: string; abort: AbortController }

/** Model name and provider for the status line. */
function footerModel(agent: AgentView | undefined, id: string | null | undefined): { model: string; provider?: string } {
  if (!id || id === "default") {
    // Name the model that "default" means: Claude lists it as "Opus 5.5 · …", Codex marks its default model.
    const d = agent?.models.find((x) => x.isDefault || x.id === "default");
    const name = d ? (d.id === "default" ? d.description?.split(" · ")[0] : d.displayName) : undefined;
    const src = agent ? modelSource(agent, d?.id ?? "x").provider : "";
    return { model: name ? `${name} (default)` : "default", provider: src.includes(" via ") ? src.replace(/ via .*$/, "") : undefined };
  }
  const m = agent?.models.find((x) => x.id === id);
  const src = agent ? modelSource(agent, id) : undefined;
  return { model: m?.displayName && m.displayName !== id ? m.displayName : src?.name ?? id, provider: src?.provider.includes(" via ") ? src.provider.replace(/ via .*$/, "") : undefined };
}

export function App({ controller, pool: givenPool, automation, cwd, dataDir, dbPath, initial, imagePrinted, terminal }: AppProps) {
  const { exit, suspendTerminal } = useApp();
  const pool = useRef<SessionPool>(givenPool ?? new SessionPool(controller)).current;
  const ctl = pool.current;
  const { state, reasoning } = useController(ctl);
  const tools = toolDisplay(ctl.config.preferences.get("toolDisplay"));
  const bindings = readBindings(ctl.config.preferences.get(KEY_BINDINGS_PREF));
  const store = useRef<TranscriptStore>(new TranscriptStore({ imagePrinted })).current;
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const [ready, setReady] = useState(false);
  const [overlay, setOverlay] = useState<Overlay | undefined>();
  const history = useRef<string[]>([]).current;
  const [insert, setInsert] = useState<{ id: number; text: string } | undefined>();
  const [files, setFiles] = useState<(Attachment | PasteAttachment)[]>([]);
  const [run, setRun] = useState<ProjectRun | undefined>();
  const fileList = useRef<{ cwd: string; at: number; names: string[] }>({ cwd: "", at: 0, names: [] }).current;

  const readyRef = useRef(false);
  const say = useCallback((text: string, tone: Tone = "info") => {
    // Right after a session switch the store still holds the old one; a notice put there would be lost with it.
    const st = pool.current.getState();
    if (readyRef.current) store.sync(st, st.session?.projectPath ?? cwd, toolDisplay(pool.current.config.preferences.get("toolDisplay")));
    store.notice(text, tone);
    bump();
  }, [store]);

  useEffect(() => {
    const off = [pool.onChange(bump), pool.onNotice((n) => {
      say(n.text, n.kind === "failed" ? "error" : "info");
      terminal?.notice(n.kind, notifyMode(pool.current.config.preferences.get("notify")));
    })];
    const auto = automation ? new Automation(pool, dataDir, (t, bad) => say(printable(t), bad ? "error" : "info")) : undefined;
    auto?.start();
    return () => { off.forEach((f) => f()); auto?.stop(); };
  }, []);

  useEffect(() => {
    if (!terminal) return;
    let waiting = false;
    const refresh = (current: ReturnType<RootsController["getState"]>) => {
      if (pool.current !== ctl) return;
      const needsAnswer = !!(current.activeTurn?.permissions.length || current.activeTurn?.questions.length);
      if (current.session) {
        terminal.title(needsAnswer ? "Waiting" : current.busy ? "Working" : "Ready", current.session.title);
      }
      if (needsAnswer && !waiting) terminal.notice("waiting", notifyMode(ctl.config.preferences.get("notify")));
      waiting = needsAnswer;
    };
    refresh(ctl.getState());
    return ctl.subscribe((n) => {
      if (n.kind === "state") refresh(n.state);
      else if (pool.current === ctl) {
        if (n.event.type === "turn.completed") terminal.notice("finished", notifyMode(ctl.config.preferences.get("notify")));
        else if (n.event.type === "execution.error") terminal.notice("failed", notifyMode(ctl.config.preferences.get("notify")));
      }
    });
  }, [ctl, terminal]);

  // Startup: pick/create the session before the first banner is committed.
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        if (!ctl.getState().session) {
          if (initial?.resume) await ctl.resumeSession(initial.resume);
          else if (initial?.continue) (await ctl.resumeLatest(cwd)) ?? (await ctl.newSession(cwd));
          else await ctl.newSession(cwd);
          // Never go on silently with another agent: that could bill another account.
          if (initial?.agent && !(await ctl.switchAgent(initial.agent, initial.model))) {
            throw new Error(`Could not start with "${initial.agent}": ${ctl.getState().error ?? "unknown reason"}. This session uses ${agentName(ctl.getState(), ctl.getState().session?.activeInstanceId ?? null)}. Select an agent with /agent.`);
          }
          if (!initial?.agent && initial?.model) await ctl.setModel(initial.model);
        }
        readyRef.current = !dead;
      } catch (e) {
        readyRef.current = !dead;
        if (!dead) say(errText(e), "error");
      }
      if (!dead) setReady(true);
    })();
    return () => { dead = true; };
  }, []);

  // Probe auth + models only for the active agent (never for all of them).
  const activeId = state.session?.activeInstanceId;
  useEffect(() => {
    if (ready && activeId) ctl.probeAgent(activeId, { maxAgeMs: PROBE_FRESH_MS }).catch(() => {});
  }, [ready, activeId]);

  if (ready) store.sync(state, state.session?.projectPath ?? cwd, tools);
  const root = state.session?.projectPath ?? cwd;

  /** Tracked and new files for @completion, refreshed in the background. */
  const loadFiles = () => {
    if (fileList.cwd === root && Date.now() - fileList.at < FILE_LIST_MS) return;
    fileList.at = Date.now();
    if (fileList.cwd !== root) { fileList.cwd = root; fileList.names = []; }
    git(root, ["ls-files", "-co", "--exclude-standard", "-z"]).then((r) => {
      if (r.code === 0 && fileList.cwd === root) { fileList.names = r.stdout.split("\0").filter(Boolean); bump(); }
    }).catch(() => {});
  };
  const findFiles = (part: string): string[] => {
    loadFiles();
    const q = part.toLowerCase();
    const score = (f: string) => { const l = f.toLowerCase(); const base = l.slice(l.lastIndexOf("/") + 1); return base.startsWith(q) ? 0 : base.includes(q) ? 1 : l.includes(q) ? 2 : 9; };
    return fileList.names.map((f) => [score(f), f] as const).filter(([n]) => n < 9).sort((a, b) => a[0] - b[0] || a[1].length - b[1].length).slice(0, 8).map(([, f]) => f);
  };
  const compose = (text: string) => setInsert((i) => ({ id: (i?.id ?? 0) + 1, text }));
  const addAttachment = (a: Attachment) => setFiles((l) => (l.some((x) => x.path === a.path) ? l : [...l, a]));
  const latestPaste = files.findLast((f): f is PasteAttachment => "pasteBytes" in f);
  const removePaste = (inline = false): string | undefined => {
    if (!latestPaste) { say("No pasted text attachment.", "dim"); return undefined; }
    const text = discardPaste(latestPaste, inline);
    setFiles((list) => list.filter((f) => f.path !== latestPaste.path));
    if (!inline) say("Pasted text removed.", "dim");
    return text;
  };
  const handlePaste = (text: string): boolean => {
    try {
      const file = attachPaste(text, dataDir) ?? droppedImage(text);
      if (!file) return false;
      addAttachment(file);
      return true;
    } catch (e) {
      say(`Could not attach the pasted text. ${errText(e)}`, "error");
      return false;
    }
  };
  /** Run something the user confirmed or picked; show a failure instead of crashing. */
  const attempt = (f: () => unknown) => { void (async () => { try { await f(); } catch (e) { say(errText(e), "error"); } })(); };
  const runProjectCommand = (name: string, command: string, dir: string) => {
    if (run) return say(`"${run.name}" still runs. Press Esc in an empty composer to stop it.`, "error");
    const r: ProjectRun = { name, output: "", abort: new AbortController() };
    setRun(r);
    say(`$ ${printable(command)}`, "dim");
    let last = 0;
    attempt(async () => {
      try {
        const code = await runCommand(dir, { run: command }, { signal: r.abort.signal, env: commandEnv(), onOutput: (t) => {
          r.output = (r.output + t).slice(-OUTPUT_KEPT);
          if (Date.now() - last > 100) { last = Date.now(); bump(); }
        } });
        const tail = r.output.trimEnd().split("\n").slice(-40).map((l) => printable(Bun.stripANSI(l))).join("\n");
        say(`${tail}${tail ? "\n" : ""}${r.abort.signal.aborted ? `${name} stopped.` : code === 0 ? `${name} finished.` : `${name} failed (exit code ${code}).`}`, code === 0 || r.abort.signal.aborted ? "dim" : "error");
        if (code !== 0 && !r.abort.signal.aborted) compose(`"${command}" failed with exit code ${code}. Fix it. Output:\n${tail}`);
      } finally { setRun(undefined); }
    });
  };

  const ctx: SlashCtx = {
    ctl, pool, cwd, dataDir, dbPath, say, compose, addAttachment, removePaste, runProjectCommand,
    open: setOverlay,
    redraw: () => { store.sessionId = undefined; bump(); },
    clear: () => {
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
      store.clear(ctl.getState(), root);
      bump();
    },
    exit: () => exit(),
  };

  const takeAttachments = (text: string): Attachment[] => {
    const all = [...files, ...mentionedFiles(text, root)].filter((a, i, l) => l.findIndex((x) => x.path === a.path) === i);
    if (files.length) setFiles([]);
    return all;
  };
  const submit = (draft: string) => {
    const text = draft || "Read the attached text.";
    history.push(text);
    if (text.startsWith("//") && parseSlash(text.slice(1))) attempt(() => ctl.submit(text.slice(1), { raw: true }));
    else if (text.startsWith("/") && parseSlash(text) && !/^\/[^\s]*\//.test(text)) attempt(() => runSlash(ctx, text));
    else {
      const others = pool.sharingDirectory(ctl);
      if (others.length && !state.busy) say(`Note: "${others[0]}" also works in this folder now. They can overwrite each other's files. /worktree gives a session its own folder.`, "dim");
      const attachments = takeAttachments(text);
      attempt(() => ctl.submit(text, attachments.length ? { attachments } : {}));
    }
  };
  const steer = (draft: string) => {
    const text = draft || "Read the attached text.";
    history.push(text);
    const attachments = takeAttachments(text);
    attempt(async () => { if ((await ctl.steer(text, attachments.length ? attachments : undefined)) === "queued") say("The agent cannot take a message now. It is queued.", "dim"); });
  };
  /** Drafts survive a restart, unless one looks like it holds a secret. */
  const drafts = (): string[] => ctl.config.preferences.get<string[]>("drafts") ?? [];
  const stash = (text: string): string | undefined => {
    const prefs = ctl.config.preferences;
    if (text.trim()) {
      try { prefs.set("drafts", [...drafts(), text].slice(-100)); say(`Draft stored. ${keyLabel("composer", "store-draft", bindings)} in an empty line brings it back.`, "dim"); return undefined; }
      catch { say("This draft looks like it contains a secret, so it was not stored.", "error"); return text; }
    }
    const l = drafts();
    if (l.length) prefs.set("drafts", l.slice(0, -1));
    return l[l.length - 1];
  };

  const sess = state.session;
  const turn = state.activeTurn;
  const perm = turn?.permission;
  const question = perm ? undefined : turn?.questions[0];
  const agent = findAgent(state, sess?.activeInstanceId);
  const openToolOutput = () => {
    if (!sess) return;
    const outputs = recentToolOutputs(ctl.getState().messages, ctl.repos.events.list(sess.id));
    if (!outputs.length) return say("No recent tool calls.", "dim");
    setOverlay({ kind: "tool-output", outputs });
  };
  const close = () => setOverlay(undefined);

  const doSwitch = async (agentId: string, modelId?: string) => {
    close();
    const ok = await ctl.switchAgent(agentId, modelId);
    if (ok) say(`Switched to ${agentName(ctl.getState(), agentId)}${modelId ? ` (${modelId})` : ""}. Context will be handed off on your next message.`, "dim");
  };

  /** Give the terminal to a program and take it back after the program exits. */
  const suspend = async <T,>(fn: () => Promise<T>): Promise<T> => {
    let r!: T;
    terminal?.pause(); // before Ink lets go of the input
    try { await suspendTerminal(async () => { r = await fn(); }); } finally { terminal?.resume(); }
    return r;
  };

  const editDraft = async (text: string): Promise<string | undefined> => {
    try { return await editPrompt(text, suspend); }
    catch (e) { say(errText(e), "error"); return undefined; }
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
          ctl.probeAgent(id, { maxAgeMs: PROBE_FRESH_MS })
            .then((a) => { if (a?.models.length) setOverlay({ kind: "model", agentId: id, switchAgent: true }); else return doSwitch(id); })
            .catch((e) => say(errText(e), "error"));
        }}
      />
    );
  } else if (overlay?.kind === "model") {
    const a = findAgent(state, overlay.agentId);
    const pickModel = (modelId: string | undefined) => {
      close();
      if (modelId) ctl.setModel(modelId).then(() => say(`Model set to ${modelId}.`, "dim")).catch((e) => say(errText(e), "error"));
      else ctl.clearModel().then(() => say("Model reset to the agent's default.", "dim")).catch((e) => say(errText(e), "error"));
    };
    overlayEl = overlay.all ? (
      <AllModelsPicker
        agents={state.agents}
        currentAgentId={sess?.activeInstanceId}
        currentModelId={sess?.activeModelId}
        probe={(id) => ctl.probeAgent(id, { maxAgeMs: PROBE_FRESH_MS })}
        onCancel={close}
        onSelect={(agentId, modelId) => { if (agentId === sess?.activeInstanceId) pickModel(modelId); else void doSwitch(agentId, modelId); }}
      />
    ) : (
      <ModelPicker
        agent={a}
        currentModelId={overlay.agentId === sess?.activeInstanceId ? sess?.activeModelId : undefined}
        onCancel={close}
        onSelect={(modelId) => { if (overlay.switchAgent) void doSwitch(overlay.agentId, modelId); else pickModel(modelId); }}
      />
    );
  } else if (overlay?.kind === "login") {
    overlayEl = (
      <LoginPicker
        agents={state.agents}
        probe={(id) => ctl.probeAgent(id, { maxAgeMs: PROBE_FRESH_MS })}
        onCancel={close}
        onRun={async (id) => {
          const line = await signInAgent(ctl, id, suspend);
          // Signed in: go straight to that agent's models. Choosing one switches to it.
          const a = findAgent(ctl.getState(), id);
          if (a?.auth?.ready && a.models.length) { say(line, "dim"); setOverlay({ kind: "model", agentId: id, switchAgent: id !== sess?.activeInstanceId }); }
          return line;
        }}
      />
    );
  } else if (overlay?.kind === "pick") {
    const o = overlay;
    overlayEl = <Picker key={o.title} filter title={o.title} subtitle={o.subtitle} items={o.items} onCancel={close} onSelect={(it) => { close(); attempt(() => o.onPick(it.id)); }} />;
  } else if (overlay?.kind === "tool-output") {
    overlayEl = <ToolOutputView outputs={overlay.outputs} isActive={!perm && !question} onClose={close} />;
  } else if (overlay?.kind === "diff") {
    overlayEl = <DiffView title={overlay.title} diff={overlay.diff} isActive={!perm && !question} onClose={(c) => { close(); if (c.length) compose(commentsToPrompt(c)); }} />;
  } else if (overlay?.kind === "auth") {
    const id = overlay.instanceId;
    overlayEl = (
      <Picker
        filter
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
    overlayEl = <ConfirmPrompt message={o.message} onAnswer={(yes) => { close(); if (yes) attempt(() => o.onYes()); else say("Cancelled.", "dim"); }} />;
  }

  const content = (
    <Box flexDirection="column">
      <Transcript items={store.items} epoch={store.epoch} />
      {turn && <ActiveStreamingResponse turn={turn} reasoning={reasoning} tools={tools} />}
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
      {question && (
        <QuestionPrompt key={question.requestId} request={question} isActive={!overlay || overlay.kind === "tool-output" || overlay.kind === "diff"} onAnswer={(a) => attempt(() => ctl.answerQuestion(question.requestId, a))} />
      )}
      {overlayEl}
      {run && (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>{run.name} runs · Esc in an empty composer stops it</Text>
          {run.output.trimEnd().split("\n").slice(-OUTPUT_ROWS).map((l, i) => <Text key={i} dimColor wrap="truncate-end">  {printable(Bun.stripANSI(l))}</Text>)}
        </Box>
      )}
      {state.queue.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {state.queue.slice(0, 3).map((q, i) => <Text key={q.id} dimColor wrap="truncate-end">{state.queuePaused ? "⏸" : "⏳"} {i + 1}. {printable(q.text)}</Text>)}
          <Text dimColor>{state.queue.length > 3 ? `… ${state.queue.length - 3} more · ` : ""}{state.queuePaused ? "Waiting for you: /queue go sends them · /queue edit 1 · /queue drop 1" : "Sent when the agent is done"}</Text>
        </Box>
      )}
      {state.goal && <Text dimColor wrap="truncate-end">Goal: {printable(state.goal.text)} · /goal stop</Text>}
      {files.length > 0 && <Text dimColor wrap="truncate-end">
        Attached: {files.map((f) => "pasteBytes" in f ? `Pasted text (${Math.ceil(f.pasteBytes / 1024)} KB)` : cwdName(f.path)).join(", ")}
      </Text>}
      {latestPaste && <Text dimColor wrap="truncate-end">{keyLabel("composer", "insert-paste", bindings)} insert last paste · /paste remove</Text>}
      {ready && (
        <Box display={overlay || perm || question ? "none" : "flex"} flexDirection="column" marginTop={1}>
          <PromptComposer
            busy={state.busy || !!run}
            active={!overlay && !perm && !question}
            history={history}
            onSubmit={submit}
            onInterrupt={() => { if (run && !state.busy) run.abort.abort(); else void ctl.cancel(); }}
            onSteer={steer}
            onStash={stash}
            onEditPrompt={editDraft}
            onToolOutput={openToolOutput}
            onPasteImage={() => attempt(async () => { const a = await clipboardImage(dataDir); if (a) addAttachment(a); else say("No image on the clipboard.", "dim"); })}
            onPasteText={handlePaste}
            canSendEmpty={!!latestPaste}
            onInlinePaste={latestPaste ? () => {
              try { return removePaste(true); } catch (e) { say(errText(e), "error"); return undefined; }
            } : undefined}
            findFiles={findFiles}
            insert={insert}
            onExit={() => exit()}
          />
        </Box>
      )}
      {sess && (
        <StatusFooter
          agent={agentName(state, sess.activeInstanceId)}
          {...footerModel(agent, sess.activeModelId)}
          modelId={sess.activeModelId ?? undefined}
          effort={ctl.activeEffort()}
          plan={agent?.driverId === "opencode" && sess.activeModelId ? opencodeBilling(sess.activeModelId, agent.auth?.account?.label)
            : accountText(agent?.auth).split(" · ")[0]?.match(/plan$/i) ? accountText(agent?.auth).split(" · ")[0] : undefined}
          limits={sess.activeInstanceId ? ctl.limits(sess.activeInstanceId)?.windows : undefined}
          limitsAt={sess.activeInstanceId ? ctl.limits(sess.activeInstanceId)?.ts : undefined}
          billing={agentBilling(agent)}
          cwd={cwdName(sess.projectPath)}
          title={sess.title}
          busy={state.busy}
          access={sess.access}
          context={state.context}
          branch={sess.branch}
          background={[...pool.activity()].filter(([id, a]) => id !== sess.id && a !== "idle").length}
        />
      )}
    </Box>
  );
  return <KeyBindingsContext.Provider value={bindings}>{content}</KeyBindingsContext.Provider>;
}
