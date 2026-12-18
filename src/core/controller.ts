import { ConfigService } from "../config/config.ts";
import { SecretStore } from "../config/secrets.ts";
import { redactSecrets } from "../storage/redact.ts";
import { openDb, resolveDataDir, type RootsDb } from "../storage/db.ts";
import { makeRepos, type MessageRow, type Repos, type SessionRow } from "../storage/repositories.ts";
import { checkAuthAllowed } from "./compliance.ts";
import { gitSummary } from "./git.ts";
import { HandoffService } from "./handoff.ts";
import { PERMISSION_CANCELLED, PermissionCoordinator } from "./permissions.ts";
import { AdapterRegistry, DriverRegistry, InstanceRegistry } from "./registry.ts";
import type {
  AgentAdapter, AgentAvailability, AgentInstanceConfig, AgentCapabilities, AgentEvent, AgentEventBody, AgentSession, AuthStatus,
  DriverDefinition, ModelInfo, ToolKind, ToolStatus,
} from "./types.ts";

export type PermissionRequest = Extract<AgentEvent, { type: "permission.requested" }>;

export interface ToolCallState { toolCallId: string; kind: ToolKind; title: string; status: ToolStatus; output?: string }

export interface ActiveTurn {
  turnId: string;
  instanceId: string;
  /** Streaming assistant text so far. */
  text: string;
  tools: Record<string, ToolCallState>;
  /** Oldest pending permission request (the one to show). */
  permission?: PermissionRequest;
  /** All pending permission requests, oldest first. */
  permissions: PermissionRequest[];
}

export interface AgentView {
  instanceId: string;
  driverId: string;
  displayName: string;
  availability?: AgentAvailability;
  auth?: AuthStatus;
  /** Compliance gate result. */
  allowed: boolean;
  blockedReason?: string;
  capabilities?: AgentCapabilities;
  models: ModelInfo[];
  error?: string;
}

export interface SessionView {
  id: string;
  projectPath: string;
  title: string;
  activeInstanceId: string | null;
  activeModelId: string | null;
  /** Agent that was active before the last switchAgent (this process only). */
  previousInstanceId?: string;
}

export interface ControllerState {
  session?: SessionView;
  /** Persisted transcript (user/assistant/tool/system rows), including interrupted ones. */
  messages: MessageRow[];
  activeTurn?: ActiveTurn;
  agents: AgentView[];
  busy: boolean;
  /** Last user-visible error (blocked agent, not signed in, ...). Cleared on next successful action. */
  error?: string;
}

export type ControllerNotification =
  | { kind: "state"; state: ControllerState }
  | { kind: "event"; event: AgentEvent };

export interface ControllerDeps {
  repos: Repos;
  config: ConfigService;
  instances: InstanceRegistry;
  adapters: AdapterRegistry;
  handoff?: HandoffService;
  gitSummary?: (cwd: string) => Promise<string>;
  /** Max wait for adapter.cancel before the adapter is disposed (default 12s). */
  cancelTimeoutMs?: number;
}

const NOTIFY_INTERVAL_MS = 33; // ~30/s
const PERSIST_INTERVAL_MS = 500;
const CANCEL_TIMEOUT_MS = 12_000;
const FORCE_GRACE_MS = 500;
const DISPOSE_TIMEOUT_MS = 5_000;
/** Resolves with the promise's value, or `fallback` (default undefined) after ms. Never rejects. */
function withTimeout<T, F = undefined>(p: Promise<T>, ms: number, fallback?: F): Promise<T | F | undefined> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}
const toView = (s: SessionRow, prev?: string): SessionView => ({
  id: s.id, projectPath: s.projectPath, title: s.title, activeInstanceId: s.activeInstanceId, activeModelId: s.activeModelId, previousInstanceId: prev,
});
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class RootsController {
  private listeners = new Set<(n: ControllerNotification) => void>();
  private state: ControllerState = { messages: [], agents: [], busy: false };
  private permissions = new PermissionCoordinator();
  private handoff: HandoffService;
  private eventSeq = 0;
  private liveSessions = new Map<string, AgentSession>(); // `${rootsSessionId}:${instanceId}`
  private turnCtl?: AbortController;
  private turnDone?: Promise<void>;
  private turnInstanceId?: string;
  /** Pending config-change work (adapter eviction); send/switchAgent wait for it. */
  private configWork: Promise<void> = Promise.resolve();
  private unsubConfig?: () => void;
  private activeSession?: AgentSession;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private lastNotify = 0;
  private repos: Repos;

  constructor(private deps: ControllerDeps) {
    this.repos = deps.repos;
    this.handoff = deps.handoff ?? new HandoffService();
    this.unsubConfig = deps.config.onChange((id) => this.onInstanceChanged(id));
  }

  // ---- subscription -------------------------------------------------------

  subscribe(listener: (n: ControllerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  getState(): ControllerState { return this.snapshot(); }

  private snapshot(): ControllerState {
    const t = this.state.activeTurn;
    return { ...this.state, activeTurn: t ? { ...t, tools: { ...t.tools } } : undefined };
  }
  /** Immediate state notification. */
  private notify() {
    if (this.notifyTimer) { clearTimeout(this.notifyTimer); this.notifyTimer = undefined; }
    this.lastNotify = Date.now();
    const state = this.snapshot();
    for (const l of this.listeners) l({ kind: "state", state });
  }
  /** Throttled (~30/s, trailing edge) for streaming. */
  private notifyThrottled() {
    if (this.notifyTimer) return;
    const wait = Math.max(0, NOTIFY_INTERVAL_MS - (Date.now() - this.lastNotify));
    this.notifyTimer = setTimeout(() => { this.notifyTimer = undefined; this.notify(); }, wait);
  }

    // ---- events -------------------------------------------------------------

  private emit(e: AgentEvent): AgentEvent {
    const sid = this.state.session?.id;
    if (sid) {
      e = { ...e, seq: ++this.eventSeq };
      try { this.repos.events.append(e); } catch { /* session deleted mid-turn */ }
    }
    for (const l of this.listeners) l({ kind: "event", event: e });
    return e;
  }
  private synth(body: AgentEventBody, turnId?: string, meta?: Record<string, unknown>): AgentEvent {
    return this.emit({
      rootsSessionId: this.state.session?.id ?? "", instanceId: this.state.session?.activeInstanceId ?? "", turnId, ts: Date.now(), ...(meta ? { meta } : {}), ...body,
    } as AgentEvent);
  }
  private fail(message: string, turnId?: string, code?: string) {
    message = redactSecrets(message);
    this.state.error = message;
    this.synth({ type: "execution.error", message, recoverable: true }, turnId, code ? { code } : undefined);
    this.notify();
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Cheap: detects installed agents and applies the compliance gate. Never authenticates or lists models. */
  async init() { await this.refreshAgents(); }

  async dispose() {
    this.unsubConfig?.();
    this.unsubConfig = undefined;
    await this.cancel();
    await withTimeout(this.deps.adapters.disposeAll(), DISPOSE_TIMEOUT_MS);
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.listeners.clear();
  }

  private baseView(inst: AgentInstanceConfig): AgentView {
    const gate = checkAuthAllowed(inst);
    return {
      instanceId: inst.id, driverId: inst.driverId, displayName: inst.displayName, allowed: gate.allowed,
      blockedReason: gate.allowed ? undefined : gate.reason, models: [],
    };
  }

  /**
   * Detect (`--version`-level) + compliance gate for every enabled agent. Auth status and model lists
   * are NOT probed here; use probeAgent for the active/selected agent, or `probe` for named ones.
   */
  async refreshAgents(opts: { probe?: string[] | "all" } = {}): Promise<AgentView[]> {
    const views = await Promise.all(this.deps.instances.list().map(async (inst): Promise<AgentView> => {
      const v = this.baseView(inst);
      try { v.availability = await this.deps.adapters.get(inst.id).detect(); } catch (e) { v.error = errMsg(e); }
      return v;
    }));
    this.state.agents = views;
    this.notify();
    const probe = opts.probe === "all" ? views.map((v) => v.instanceId) : opts.probe ?? [];
    await Promise.all(probe.map((id) => this.probeAgent(id)));
    return this.state.agents;
  }

  /** Explicitly probe one agent: capabilities, auth status and models. Skips blocked/uninstalled agents. */
  async probeAgent(instanceId: string): Promise<AgentView | undefined> {
    const inst = this.deps.instances.get(instanceId);
    if (!inst || inst.enabled === false) return undefined;
    const prior = this.state.agents.find((a) => a.instanceId === instanceId);
    const v: AgentView = { ...this.baseView(inst), availability: prior?.availability };
    try {
      const a = this.deps.adapters.get(instanceId);
      v.availability ??= await a.detect();
      if (v.allowed && v.availability.installed) {
        [v.capabilities, v.auth] = await Promise.all([a.getCapabilities(), a.getAuthStatus()]);
        if (v.auth.ready) v.models = await a.listModels().catch(() => []);
      }
    } catch (e) { v.error = errMsg(e); }
    if (this.deps.instances.get(instanceId) !== inst) return this.state.agents.find((a) => a.instanceId === instanceId); // config changed while probing
    const exists = this.state.agents.some((a) => a.instanceId === instanceId);
    this.state.agents = exists ? this.state.agents.map((a) => (a.instanceId === instanceId ? v : a)) : [...this.state.agents, v];
    this.notify();
    return v;
  }

  // ---- config changes -----------------------------------------------------

  /**
   * Any change to an instance's config invalidates its adapter (it holds the old config, e.g. the old
   * auth method) and its live native sessions. DB mappings stay; an auth-method change additionally makes
   * the stored native session stale (see ensureNative).
   */
  private onInstanceChanged(instanceId: string) {
    const work = (async () => {
      if (this.turnDone && this.turnInstanceId === instanceId) await this.cancel();
      await withTimeout(this.deps.adapters.evict(instanceId), DISPOSE_TIMEOUT_MS);
      this.dropLive(instanceId);
      this.state.agents = this.state.agents.map((v) => (v.instanceId === instanceId ? { ...this.baseView(this.deps.instances.get(instanceId) ?? { id: instanceId, driverId: v.driverId as never, displayName: v.displayName }), availability: v.availability } : v));
      this.notify();
    })().catch(() => {});
    this.configWork = this.configWork.then(() => work);
  }
  private dropLive(instanceId: string, sessionId?: string) {
    for (const k of [...this.liveSessions.keys()]) {
      const i = k.lastIndexOf(":");
      if (k.slice(i + 1) === instanceId && (!sessionId || k.slice(0, i) === sessionId)) this.liveSessions.delete(k);
    }
  }

  // ---- sessions -----------------------------------------------------------

  private loadSession(row: SessionRow) {
    this.state.session = toView(row);
    this.state.messages = this.repos.messages.listBySession(row.id);
    this.state.activeTurn = undefined;
    this.state.error = undefined;
    this.eventSeq = this.repos.events.maxSeq(row.id);
    this.notify();
  }

  async newSession(projectPath: string): Promise<SessionView> {
    await this.cancel();
    const instanceId = this.config.lastInstanceId && this.deps.instances.get(this.config.lastInstanceId)
      ? this.config.lastInstanceId : this.deps.instances.list()[0]?.id;
    const modelId = instanceId ? this.config.lastModelByInstance[instanceId] : undefined;
    const row = this.repos.sessions.create(projectPath, "New session", instanceId, modelId);
    this.loadSession(row);
    return this.state.session!;
  }
  async resumeSession(id: string): Promise<SessionView> {
    const row = this.repos.sessions.get(id);
    if (!row) throw new Error(`No session "${id}"`);
    await this.cancel();
    this.loadSession(row);
    return this.state.session!;
  }
  async resumeLatest(projectPath: string): Promise<SessionView | undefined> {
    const row = this.repos.sessions.list(projectPath)[0];
    return row ? this.resumeSession(row.id) : undefined;
  }
  /** Native agent sessions mapped to the active Roots session (for /status). */
  nativeMappings(): { instanceId: string; nativeSessionId: string; modelId: string | null }[] {
    const sid = this.state.session?.id;
    if (!sid) return [];
    return this.deps.instances.list().flatMap((i) => {
      const r = this.repos.native.get(sid, i.id);
      return r ? [{ instanceId: i.id, nativeSessionId: r.nativeSessionId, modelId: r.modelId }] : [];
    });
  }
  listSessions(projectPath?: string): SessionRow[] { return this.repos.sessions.list(projectPath); }
  searchSessions(query: string): SessionRow[] { return this.repos.sessions.search(query); }
  renameSession(id: string, title: string) {
    this.repos.sessions.rename(id, title);
    if (this.state.session?.id === id) { this.state.session = { ...this.state.session, title }; this.notify(); }
  }
  async deleteSession(id: string) {
    if (this.state.session?.id === id) {
      await this.cancel();
      this.state.session = undefined; this.state.messages = [];
    }
    for (const k of [...this.liveSessions.keys()]) if (k.startsWith(`${id}:`)) this.liveSessions.delete(k);
    this.repos.sessions.delete(id);
    this.notify();
  }

  /** Config service (auth methods, opt-ins, instances). Exposed for the CLI. */
  get config() { return this.deps.config; }

  // ---- agent / model switching -------------------------------------------

  /** Returns false (with state.error set) if the target is blocked. Context is delivered lazily on next send. */
  async switchAgent(instanceId: string, modelId?: string): Promise<boolean> {
    const sess = this.state.session;
    if (!sess) throw new Error("No active session");
    await this.cancel();
    await this.configWork;
    const inst = this.deps.instances.get(instanceId);
    if (!inst) { this.fail(`Unknown agent "${instanceId}"`); return false; }
    const gate = checkAuthAllowed(inst);
    if (!gate.allowed) { this.fail(gate.reason); return false; }
    const model = modelId ?? this.config.lastModelByInstance[instanceId] ?? null;
    const prev = sess.activeInstanceId ?? undefined;
    this.repos.sessions.setActive(sess.id, instanceId, model);
    this.config.lastInstanceId = instanceId;
    if (model) this.config.setLastModel(instanceId, model);
    this.state.session = { ...sess, activeInstanceId: instanceId, activeModelId: model, previousInstanceId: prev };
    this.state.error = undefined;
    // A cached live session was created with another model: apply it now (or drop it so the next send does).
    const live = this.liveSessions.get(`${sess.id}:${instanceId}`);
    if (live && model && live.modelId !== model) await this.applyModelToLive(sess.id, instanceId, live, model);
    this.notify();
    return true;
  }

  /** Apply a model to a cached live native session: setModel when supported, otherwise drop it (next send recreates with the model). */
  private async applyModelToLive(sessionId: string, instanceId: string, live: AgentSession, modelId: string | undefined) {
    try {
      if (modelId) {
        const adapter = this.deps.adapters.get(instanceId);
        const caps = await adapter.getCapabilities();
        if (caps.modelSwitch && caps.modelSwitchMidSession && adapter.setModel) {
          await adapter.setModel(live, modelId);
          live.modelId = modelId;
          return;
        }
      }
    } catch { /* fall through: drop the live session */ }
    this.dropLive(instanceId, sessionId);
  }

  async setModel(modelId?: string) {
    if (!modelId) return this.clearModel();
    const sess = this.state.session;
    if (!sess?.activeInstanceId) throw new Error("No active agent");
    const id = sess.activeInstanceId;
    const live = this.liveSessions.get(`${sess.id}:${id}`);
    if (live) await this.applyModelToLive(sess.id, id, live, modelId);
    this.repos.sessions.setActive(sess.id, id, modelId);
    this.config.setLastModel(id, modelId);
    this.state.session = { ...sess, activeModelId: modelId };
    this.notify();
  }

  /** Back to the agent's default model ("/model default"). */
  async clearModel() {
    const sess = this.state.session;
    if (!sess?.activeInstanceId) throw new Error("No active agent");
    const id = sess.activeInstanceId;
    this.dropLive(id, sess.id); // a running native session cannot be told "use the default"
    this.repos.sessions.setActive(sess.id, id, null);
    this.config.clearLastModel(id);
    this.state.session = { ...sess, activeModelId: null };
    this.notify();
  }

  // ---- turns --------------------------------------------------------------

  private persistNative(sessionId: string, inst: AgentInstanceConfig, native: AgentSession, modelId?: string) {
    if (!native.nativeSessionId) return; // id not known yet: do not store an empty mapping
    this.repos.native.upsert(sessionId, inst.id, native.nativeSessionId, native.modelId ?? modelId);
    this.config.setNativeAuthMethod(`${sessionId}:${inst.id}`, inst.authMethodId);
  }

  private async ensureNative(adapter: AgentAdapter, sess: SessionView, inst: AgentInstanceConfig): Promise<{ native: AgentSession; isNew: boolean; notice?: string }> {
    const key = `${sess.id}:${inst.id}`;
    let cached = this.liveSessions.get(key);
    // The process that held the cached session is gone: forget the handle and resume it below.
    if (cached && adapter.isSessionLive?.(cached) === false) { this.liveSessions.delete(key); cached = undefined; }
    if (cached) return { native: cached, isNew: false };
    const opts = { rootsSessionId: sess.id, cwd: sess.projectPath, modelId: sess.activeModelId ?? undefined };
    const row = this.repos.native.get(sess.id, inst.id);
    const caps = await adapter.getCapabilities();
    // A native session started under another auth method may still be bound to that method's billing/identity.
    const recorded = this.config.getNativeAuthMethod(key);
    const stale = !!row && recorded !== undefined && recorded !== inst.authMethodId;
    let native: AgentSession;
    let isNew = true;
    let notice: string | undefined;
    if (row?.nativeSessionId && !stale && caps.resume && adapter.resumeSession) {
      try {
        native = await adapter.resumeSession(row.nativeSessionId, opts);
        isNew = false;
      } catch (e) {
        notice = `Could not resume the previous ${inst.displayName} session (${errMsg(e)}). Started a new one and re-sent the conversation so far.`;
        native = await adapter.createSession(opts);
      }
    } else {
      if (stale) notice = `${inst.displayName} auth method changed (${recorded} -> ${inst.authMethodId ?? "default"}). Started a new session and re-sent the conversation so far.`;
      native = await adapter.createSession(opts);
    }
    this.persistNative(sess.id, inst, native, opts.modelId);
    this.liveSessions.set(key, native);
    this.synth({ type: "session.started", nativeSessionId: native.nativeSessionId, modelId: native.modelId, resumed: !isNew });
    return { native, isNew, notice };
  }

  /** Runs one turn; resolves when it finishes (completed, cancelled or error). */
  async send(prompt: string): Promise<void> {
    const sess = this.state.session;
    if (!sess) throw new Error("No active session");
    if (this.state.busy) throw new Error("A turn is already running");
    const instanceId = sess.activeInstanceId;
    const inst = instanceId ? this.deps.instances.get(instanceId) : undefined;
    if (!instanceId || !inst) return this.fail("No agent selected.");

    // The abort controller exists from the very first moment, so cancel() works during the pre-flight awaits.
    const ctl = new AbortController();
    this.turnCtl = ctl;
    this.turnInstanceId = instanceId;
    this.state.busy = true;
    this.state.error = undefined;
    const done = this.runTurn(sess, instanceId, prompt, ctl, this.configWork);
    this.turnDone = done.then(() => {}, () => {});
    try { await done; } finally {
      if (this.turnCtl === ctl) {
        this.state.busy = false; this.state.activeTurn = undefined;
        this.turnDone = undefined; this.turnCtl = undefined; this.turnInstanceId = undefined; this.activeSession = undefined;
        this.notify();
      }
    }
  }

  private syncPermissions(turn: ActiveTurn) {
    turn.permissions = this.permissions.list();
    turn.permission = turn.permissions[0];
  }

  private async runTurn(sess: SessionView, instanceId: string, prompt: string, ctl: AbortController, configWait: Promise<void>) {
    const signal = ctl.signal;
    const turnId = crypto.randomUUID();
    const cancelledEarly = () => { this.synth({ type: "execution.cancelled" }, turnId); this.notify(); };
    const startTitle = () => {
      if (sess.title === "New session") {
        const title = prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "New session";
        this.repos.sessions.rename(sess.id, title);
        this.state.session = { ...this.state.session!, title };
        sess = { ...sess, title };
      }
    };
    /** Auth/compliance gate rejection: keep the prompt and the reason visible in the transcript. */
    const blocked = (reason: string, code: string) => {
      this.repos.messages.append(sess.id, { role: "user", content: prompt, turnId });
      this.repos.messages.append(sess.id, { role: "system", content: `blocked: ${reason}`, turnId, meta: { code } });
      startTitle();
      this.state.messages = this.repos.messages.listBySession(sess.id);
      this.fail(reason, turnId, code);
    };

    await configWait;
    if (signal.aborted) return cancelledEarly();
    const inst = this.deps.instances.get(instanceId);
    if (!inst) return this.fail("No agent selected.", turnId);
    // 1. Compliance + auth gate, every turn.
    const gate = checkAuthAllowed(inst);
    if (!gate.allowed) return blocked(gate.reason, "auth_blocked");
    let adapter: AgentAdapter;
    let auth: AuthStatus;
    try { adapter = this.deps.adapters.get(instanceId); auth = await adapter.getAuthStatus(); } catch (e) { return this.fail(`Auth check failed: ${errMsg(e)}`, turnId, "auth_check_failed"); }
    if (signal.aborted) return cancelledEarly();
    if (!auth.ready) return blocked(auth.blockedReason ?? `${inst.displayName} is not ready: ${auth.detail}`, "auth_blocked");

    // 2. Native session.
    let nativeInfo: Awaited<ReturnType<RootsController["ensureNative"]>>;
    try { nativeInfo = await this.ensureNative(adapter, sess, inst); } catch (e) {
      if (signal.aborted) return cancelledEarly();
      return this.fail(`Could not start ${inst.displayName} session: ${errMsg(e)}`, turnId);
    }
    const { native, isNew } = nativeInfo;
    let notice = nativeInfo.notice;
    this.activeSession = native;
    if (signal.aborted) return cancelledEarly();
    if (notice) {
      notice = redactSecrets(notice);
      this.synth({ type: "reasoning.status", text: notice }, turnId);
      this.repos.messages.append(sess.id, { role: "system", content: notice, turnId, meta: { code: "native_session_reset" } });
    }

    // 3. Handoff context (lazy, once per target native session until transcript advances).
    const messages = this.repos.messages.listBySession(sess.id);
    const nrow = this.repos.native.get(sess.id, instanceId);
    const known = !isNew && native.nativeSessionId && nrow && nrow.handoffSeq > 0 ? nrow : undefined;
    const lastOther = [...messages].reverse().find((m) => m.instanceId && m.instanceId !== instanceId)?.instanceId;
    const base = { messages, fromInstance: lastOther ? this.deps.instances.get(lastOther) : undefined, toInstance: inst, nativeSession: known, cwd: sess.projectPath };
    let handoffId: string | undefined;
    let handoffContext: string | undefined;
    if (this.handoff.build({ ...base, gitSummary: "" })) {
      const git = await (this.deps.gitSummary ?? gitSummary)(sess.projectPath).catch(() => "");
      if (signal.aborted) return cancelledEarly();
      const h = this.handoff.build({ ...base, gitSummary: git })!;
      handoffContext = h.content;
      handoffId = this.repos.handoffs.record({
        rootsSessionId: sess.id, fromInstanceId: lastOther ?? null, toInstanceId: instanceId,
        nativeSessionId: native.nativeSessionId, uptoSeq: h.uptoSeq, content: h.content, status: "delivered",
      });
    }

    // 4. Persist user message + interrupted assistant placeholder.
    this.repos.messages.append(sess.id, { role: "user", content: prompt, turnId });
    startTitle();
    const assistant = this.repos.messages.append(sess.id, {
      role: "assistant", content: "", status: "interrupted", instanceId, modelId: sess.activeModelId ?? undefined, turnId,
    });
    this.state.messages = this.repos.messages.listBySession(sess.id);
    const turn: ActiveTurn = { turnId, instanceId, text: "", tools: {}, permissions: [] };
    this.state.activeTurn = turn;
    this.notify();

    // 5. Stream. Segments are kept per messageId, in arrival order; the persisted text is all of them.
    const segments = new Map<string, string>();
    const rebuild = () => { turn.text = [...segments.values()].filter((t) => t.length > 0).join("\n\n"); };
    let terminal: AgentEvent["type"] | undefined;
    let terminalError: string | undefined;
    let sessionGone = false;
    let lastPersist = 0;
    let persistedNativeId = native.nativeSessionId;
    const it = adapter.execute(native, { turnId, prompt, handoffContext }, signal)[Symbol.asyncIterator]();
    // If the adapter ignores the abort entirely, stop waiting for it after the cancel timeout.
    const cancelMs = this.deps.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const forced = new Promise<"forced">((resolve) => {
      const arm = () => { forceTimer = setTimeout(() => resolve("forced"), cancelMs + FORCE_GRACE_MS); };
      if (signal.aborted) arm(); else signal.addEventListener("abort", arm, { once: true });
    });
    try {
      while (true) {
        const next = it.next();
        next.catch(() => {}); // may lose the race below; never leave an unhandled rejection
        const r = await Promise.race([next, forced]);
        if (r === "forced") { void Promise.resolve(it.return?.(undefined)).catch(() => {}); break; }
        if (r.done) break;
        const e = this.emit({ ...r.value, turnId: r.value.turnId ?? turnId });
        switch (e.type) {
          case "session.started":
            // Some agents (Claude) only learn their native id during the first turn.
            if (e.nativeSessionId && e.nativeSessionId !== native.nativeSessionId) native.nativeSessionId = e.nativeSessionId;
            break;
          case "message.delta":
            segments.set(e.messageId, (segments.get(e.messageId) ?? "") + e.text);
            rebuild();
            if (Date.now() - lastPersist > PERSIST_INTERVAL_MS) { lastPersist = Date.now(); this.repos.messages.update(assistant.id, { content: turn.text }); }
            if (native.nativeSessionId !== persistedNativeId) { persistedNativeId = native.nativeSessionId; this.persistNative(sess.id, inst, native); }
            this.notifyThrottled();
            continue;
          case "message.completed":
            if (e.text) segments.set(e.messageId, e.text); else if (!segments.has(e.messageId)) segments.set(e.messageId, "");
            rebuild();
            break;
          case "tool.started": turn.tools[e.toolCallId] = { toolCallId: e.toolCallId, kind: e.kind, title: e.title, status: "running" }; break;
          case "tool.updated": {
            const t = turn.tools[e.toolCallId];
            if (t) turn.tools[e.toolCallId] = { ...t, status: e.status ?? t.status, output: e.output ?? t.output, title: e.title ?? t.title };
            break;
          }
          case "tool.completed": {
            const t = turn.tools[e.toolCallId];
            turn.tools[e.toolCallId] = { ...(t ?? { toolCallId: e.toolCallId, kind: "other" as ToolKind, title: e.toolCallId }), status: e.status, output: e.output };
            this.repos.messages.append(sess.id, {
              role: "tool", instanceId, turnId, content: `${t?.title ?? e.toolCallId} (${e.status})`,
              meta: { toolCallId: e.toolCallId, kind: t?.kind, files: e.files ?? [] },
            });
            break;
          }
          case "permission.requested": this.permissions.track(adapter, e); this.syncPermissions(turn); break;
          case "permission.resolved": this.permissions.drop(e.requestId); this.syncPermissions(turn); break;
          case "turn.completed": case "execution.cancelled": terminal = e.type; break;
          case "execution.error":
            terminal = e.type; terminalError = e.message; this.state.error = e.message;
            if (e.sessionGone) sessionGone = true;
            break;
        }
        if (native.nativeSessionId !== persistedNativeId) { persistedNativeId = native.nativeSessionId; this.persistNative(sess.id, inst, native); }
        this.notify();
        if (terminal) { void Promise.resolve(it.return?.(undefined)).catch(() => {}); break; } // ignore anything after the first terminal event
      }
    } catch (e) {
      terminal = "execution.error"; terminalError = errMsg(e);
      this.state.error = terminalError;
      this.synth({ type: "execution.error", message: terminalError, recoverable: false }, turnId);
    } finally {
      if (forceTimer) clearTimeout(forceTimer);
    }
    if (!terminal) {
      if (signal.aborted) { terminal = "execution.cancelled"; this.synth({ type: "execution.cancelled" }, turnId); }
      else { terminal = "execution.error"; terminalError = "Agent ended the turn without a terminal event"; this.state.error = terminalError; this.synth({ type: "execution.error", message: terminalError, recoverable: false }, turnId); }
    }

    // 6. Finalize. Only turn.completed flips the message to 'complete'.
    await withTimeout(this.permissions.cancelAll(), DISPOSE_TIMEOUT_MS);
    this.syncPermissions(turn);
    if (sessionGone) {
      // The agent no longer has this session: forget it so the next send starts a new one with a full handoff.
      this.dropLive(instanceId, sess.id);
      this.repos.native.delete(sess.id, instanceId);
    } else this.persistNative(sess.id, inst, native);
    this.repos.messages.update(assistant.id, {
      content: turn.text, status: terminal === "turn.completed" ? "complete" : terminal === "execution.error" ? "error" : "interrupted",
    });
    if (terminal === "turn.completed") {
      this.repos.native.setHandoffSeq(sess.id, instanceId, this.repos.messages.latestSeq(sess.id));
    } else if (terminal === "execution.error" && handoffId) {
      this.repos.handoffs.markFailed(handoffId, terminalError ?? "adapter error");
    }
    this.repos.sessions.touch(sess.id);
    this.activeSession = undefined;
    this.state.messages = this.repos.messages.listBySession(sess.id);
  }

  /**
   * Cancel the running turn (if any) and wait for it to wind down. Bounded: if the adapter's own cancel
   * hangs, the adapter is disposed and evicted after the timeout instead of blocking forever.
   */
  async cancel(): Promise<void> {
    const done = this.turnDone;
    const ctl = this.turnCtl;
    if (!done || !ctl) return;
    ctl.abort();
    const instanceId = this.turnInstanceId;
    const native = this.activeSession;
    const ms = this.deps.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS;
    if (instanceId && native) {
      let adapterCancel: Promise<unknown>;
      try { adapterCancel = this.deps.adapters.get(instanceId).cancel(native).catch(() => {}); } catch { adapterCancel = Promise.resolve(); }
      const finished = await withTimeout(adapterCancel, ms, "timeout");
      if (finished === "timeout") {
        await withTimeout(this.deps.adapters.evict(instanceId), DISPOSE_TIMEOUT_MS);
        this.dropLive(instanceId);
      }
    }
    await withTimeout(this.permissions.cancelAll(), ms);
    await done;
  }

  async respondToPermission(requestId: string, optionId: string): Promise<void> {
    await this.permissions.resolve(requestId, optionId);
    const t = this.state.activeTurn;
    if (t) { this.syncPermissions(t); this.notify(); }
  }

  /** Answer a permission request with the cancelled outcome (never selects a real option). */
  cancelPermission(requestId: string): Promise<void> {
    return this.respondToPermission(requestId, PERMISSION_CANCELLED);
  }
}

/** Wire everything from driver definitions. The CLI passes real drivers; tests pass mocks. */
export function createController(opts: { drivers: DriverDefinition[]; db?: RootsDb; dbPath?: string }): RootsController {
  const db = opts.db ?? openDb(opts.dbPath);
  const repos = makeRepos(db);
  const config = new ConfigService(repos.instances, repos.prefs);
  const drivers = new DriverRegistry(opts.drivers);
  const instances = new InstanceRegistry(config);
  const secrets = new SecretStore();
  const adapters = new AdapterRegistry(drivers, instances, {
    getSecret: (n) => secrets.get(n), setSecret: (n, v) => secrets.set(n, v), deleteSecret: (n) => secrets.delete(n),
    prefs: repos.prefs, dataDir: resolveDataDir(), log: () => {},
  });
  return new RootsController({ repos, config, instances, adapters });
}
