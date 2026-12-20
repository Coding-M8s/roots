/** Deterministic adapter for tests only. Never registered by the CLI. */
import { PERMISSION_CANCELLED } from "../permissions.ts";
import type {
  AccessLevel, AgentAdapter, AgentCapabilities, AgentCommand, AgentEvent, AgentEventBody, AgentInstanceConfig, AgentQuestion, AgentRequest,
  AgentSession, Attachment, AuthStatus, DriverDefinition, ModelInfo, QuestionAnswers, SessionOptions, ToolKind,
} from "../types.ts";

export interface MockScript {
  deltas?: string[];
  tool?: { title: string; files?: string[] };
  /** Emit a permission request and wait for respondToPermission (or abort). */
  permission?: { title: string; toolKind?: ToolKind; paths?: string[] };
  /** Emit a question and wait for answerQuestion (null = dismissed) or abort. The answers are recorded in `questionAnswers`. */
  question?: { title?: string; questions: AgentQuestion[] };
  /** After the other steps, keep the turn open until steer() delivers a message (or abort); the turn then completes. */
  waitForSteer?: boolean;
  /** Emitted as usage.updated after the message steps. */
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; costUsd?: number; contextTokens?: number; contextWindow?: number };
  /** After emitting everything, wait until aborted instead of completing (simulates a mid-turn crash/cancel). */
  holdUntilAbort?: boolean;
  /** Emit execution.error instead of completing. */
  failWith?: string;
  /** With failWith: mark the error as "native session no longer exists". */
  sessionGone?: boolean;
  /** Multi-message turn: each entry is its own messageId (delta + completed), in order. Replaces `deltas`. */
  messages?: string[];
  /** createSession returns an empty native id; execute() learns it and emits session.started (like Claude). */
  lateNativeId?: boolean;
  /** Emit this many permission requests at once, then wait for all answers. */
  concurrentPermissions?: number;
  /** After the terminal event, keep emitting (must be ignored by the controller). */
  afterTerminal?: boolean;
  /** Emit holdUntilAbort-style hang that ignores abort entirely (adapter never ends the stream). */
  ignoreAbort?: boolean;
}

export interface MockOptions {
  script?: MockScript;
  resume?: boolean;
  authReady?: boolean;
  models?: string[];
  /** resumeSession rejects (stale native id). */
  resumeFails?: boolean;
  /** adapter.cancel never settles. */
  hangCancel?: boolean;
  /** getAuthStatus delay in ms (to test cancel during pre-flight). */
  authDelayMs?: number;
  /** Capability flags. Defaults: no steer, no compact, no images, only "ask" enforced by the agent. */
  steer?: boolean;
  compact?: boolean;
  images?: boolean;
  accessLevels?: AccessLevel[];
  accessEnforcedBy?: "agent" | "roots";
  /** What listCommands returns. */
  commands?: AgentCommand[];
}

let counter = 0;

export class MockAdapter implements AgentAdapter {
  readonly driverId = "mock" as const;
  script: MockScript;
  /** Every request this adapter received (handoffContext recorded). */
  received: AgentRequest[] = [];
  created: string[] = [];
  resumed: string[] = [];
  permissionResponses: { requestId: string; optionId: string }[] = [];
  modelSet: string[] = [];
  disposed = false;
  /** isSessionLive result (false simulates a dead agent process). */
  alive = true;
  cancelCalls = 0;
  /** Texts delivered through steer(), and the attachments that came with them. */
  steered: { text: string; attachments?: Attachment[] }[] = [];
  /** Answers received by answerQuestion, by request id (null = dismissed). */
  questionAnswers: { requestId: string; answers: QuestionAnswers | null }[] = [];
  /** SessionOptions of every createSession/resumeSession call (access, mcpServers). */
  sessionOptions: SessionOptions[] = [];
  private activeTurns = 0;
  private steerWaiters: (() => void)[] = [];
  private qWaiters = new Map<string, (a: QuestionAnswers | null) => void>();
  private waiters = new Map<string, (optionId: string) => void>();

  constructor(readonly instanceId: string, private opts: MockOptions = {}, readonly config?: AgentInstanceConfig) {
    this.script = opts.script ?? { deltas: ["Hello ", "world"] };
  }

  async detect() { return { installed: true, executablePath: "/mock", version: "0" }; }
  async getCapabilities(): Promise<AgentCapabilities> {
    return { streaming: true, resume: this.opts.resume ?? true, modelSwitch: true, modelSwitchMidSession: true, permissions: true, cancel: true, mcp: false, images: this.opts.images ?? false,
      ...(this.opts.accessLevels ? { accessLevels: this.opts.accessLevels } : {}),
      ...(this.opts.accessEnforcedBy ? { accessEnforcedBy: this.opts.accessEnforcedBy } : {}),
      ...(this.opts.steer !== undefined ? { steer: this.opts.steer } : {}),
      ...(this.opts.compact !== undefined ? { compact: this.opts.compact } : {}) };
  }
  async getAuthStatus(): Promise<AuthStatus> {
    if (this.opts.authDelayMs) await new Promise((r) => setTimeout(r, this.opts.authDelayMs));
    const ready = this.opts.authReady ?? true;
    return { ready, methodId: "mock", mode: "local", detail: ready ? "mock" : "mock not ready" };
  }
  async listModels(): Promise<ModelInfo[]> {
    return (this.opts.models ?? ["mock-1", "mock-2"]).map((id, i) => ({ id, displayName: id, isDefault: i === 0 }));
  }
  async createSession(o: SessionOptions): Promise<AgentSession> {
    const nativeSessionId = `${this.instanceId}-native-${++counter}`;
    this.created.push(nativeSessionId);
    this.sessionOptions.push(o);
    if (this.script.lateNativeId) return { rootsSessionId: o.rootsSessionId, instanceId: this.instanceId, nativeSessionId: "", cwd: o.cwd, modelId: o.modelId, mcpServers: o.mcpServers, native: nativeSessionId };
    return { rootsSessionId: o.rootsSessionId, instanceId: this.instanceId, nativeSessionId, cwd: o.cwd, modelId: o.modelId, mcpServers: o.mcpServers };
  }
  async resumeSession(nativeId: string, o: SessionOptions): Promise<AgentSession> {
    this.resumed.push(nativeId);
    this.sessionOptions.push(o);
    if (this.opts.resumeFails) throw new Error("no such native session");
    return { rootsSessionId: o.rootsSessionId, instanceId: this.instanceId, nativeSessionId: nativeId, cwd: o.cwd, modelId: o.modelId, mcpServers: o.mcpServers };
  }
  isSessionLive() { return this.alive; }
  async setModel(_s: AgentSession, modelId: string) { this.modelSet.push(modelId); }

  async *execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.activeTurns++;
    try {
      yield* this.run(session, request, signal);
    } finally {
      this.activeTurns--;
    }
  }

  private async *run(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.received.push(request);
    const steerBase = this.steered.length;
    const env = { rootsSessionId: session.rootsSessionId, instanceId: this.instanceId, nativeSessionId: session.nativeSessionId, turnId: request.turnId };
    const ev = (b: AgentEventBody) => ({ ...env, ts: Date.now(), ...b }) as AgentEvent;
    const s = this.script;
    if (s.lateNativeId && !session.nativeSessionId) {
      session.nativeSessionId = String(session.native);
      env.nativeSessionId = session.nativeSessionId;
    }
    yield ev({ type: "turn.started" });
    if (s.lateNativeId) yield ev({ type: "session.started", nativeSessionId: session.nativeSessionId, resumed: false });
    const msgId = `m-${request.turnId}`;
    for (const d of s.deltas ?? []) {
      if (signal.aborted) return yield ev({ type: "execution.cancelled" });
      yield ev({ type: "message.delta", messageId: msgId, text: d });
    }
    for (const [i, text] of (s.messages ?? []).entries()) {
      yield ev({ type: "message.delta", messageId: `${msgId}-${i}`, text });
      yield ev({ type: "message.completed", messageId: `${msgId}-${i}`, text });
    }
    if (s.tool) {
      yield ev({ type: "tool.started", toolCallId: "t1", kind: "edit", title: s.tool.title });
      yield ev({ type: "tool.completed", toolCallId: "t1", status: "completed", files: s.tool.files });
    }
    if (s.permission) {
      const requestId = `perm-${request.turnId}`;
      const answer = new Promise<string | null>((resolve) => {
        this.waiters.set(requestId, (o) => resolve(o));
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
      yield ev({
        type: "permission.requested", requestId, title: s.permission.title,
        options: [{ id: "allow", label: "Allow", decision: "allow_once" }, { id: "deny", label: "Deny", decision: "deny" }, { id: "cancel", label: "Cancel", decision: "cancel" }],
        ...(s.permission.toolKind ? { toolKind: s.permission.toolKind } : {}),
        ...(s.permission.paths ? { paths: s.permission.paths } : {}),
      });
      const optionId = await answer;
      this.waiters.delete(requestId);
      if (optionId === null) return yield ev({ type: "execution.cancelled" });
      yield ev({ type: "permission.resolved", requestId, decision: optionId === "allow" ? "allow_once" : optionId === PERMISSION_CANCELLED ? "cancel" : "deny", optionId });
    }
    if (s.question) {
      const requestId = `q-${request.turnId}`;
      const answer = new Promise<QuestionAnswers | null>((resolve) => {
        this.qWaiters.set(requestId, resolve);
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
      yield ev({ type: "question.requested", requestId, title: s.question.title, questions: s.question.questions });
      const answers = await answer;
      this.qWaiters.delete(requestId);
      yield ev({ type: "question.resolved", requestId, answered: answers !== null });
      if (signal.aborted) return yield ev({ type: "execution.cancelled" });
    }
    if (s.usage) yield ev({ type: "usage.updated", ...s.usage });
    if (s.waitForSteer) {
      if (this.steered.length === steerBase && !signal.aborted) await new Promise<void>((r) => { this.steerWaiters.push(r); signal.addEventListener("abort", () => r(), { once: true }); });
      if (signal.aborted) return yield ev({ type: "execution.cancelled" });
    }
    if (s.concurrentPermissions) {
      const ids = Array.from({ length: s.concurrentPermissions }, (_, i) => `perm-${request.turnId}-${i}`);
      const answers = ids.map((requestId) => new Promise<string | null>((resolve) => {
        this.waiters.set(requestId, (o) => resolve(o));
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }));
      for (const requestId of ids) {
        yield ev({
          type: "permission.requested", requestId, title: `perm ${requestId}`,
          options: [{ id: "allow", label: "Allow", decision: "allow_once" }, { id: "deny", label: "Deny", decision: "deny" }],
        });
      }
      for (const [i, a] of answers.entries()) {
        const optionId = await a;
        if (optionId === null) return yield ev({ type: "execution.cancelled" });
        yield ev({ type: "permission.resolved", requestId: ids[i]!, decision: optionId === "allow" ? "allow_once" : optionId === PERMISSION_CANCELLED ? "cancel" : "deny", optionId });
      }
    }
    if (s.ignoreAbort) await new Promise<void>(() => {});
    if (s.holdUntilAbort) {
      if (!signal.aborted) await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      return yield ev({ type: "execution.cancelled" });
    }
    if (s.failWith) return yield ev({ type: "execution.error", message: s.failWith, recoverable: false, ...(s.sessionGone ? { sessionGone: true } : {}) });
    if (s.deltas) yield ev({ type: "message.completed", messageId: msgId, text: s.deltas.join("") });
    yield ev({ type: "turn.completed", stopReason: "end_turn" });
    if (s.afterTerminal) {
      yield ev({ type: "message.delta", messageId: "late", text: "SHOULD-NOT-APPEAR" });
      yield ev({ type: "turn.completed", stopReason: "end_turn" });
    }
  }

  async respondToPermission(requestId: string, optionId: string) {
    this.permissionResponses.push({ requestId, optionId });
    this.waiters.get(requestId)?.(optionId);
  }
  async answerQuestion(requestId: string, answers: QuestionAnswers | null) {
    this.questionAnswers.push({ requestId, answers });
    this.qWaiters.get(requestId)?.(answers);
  }
  /** True only with the steer capability and a running turn. */
  async steer(_s: AgentSession, text: string, attachments?: Attachment[]): Promise<boolean> {
    if (!this.opts.steer || this.activeTurns === 0) return false;
    this.steered.push({ text, attachments });
    for (const w of this.steerWaiters.splice(0)) w();
    return true;
  }
  async listCommands(_cwd: string): Promise<AgentCommand[]> { return this.opts.commands ?? []; }
  async cancel() {
    this.cancelCalls++;
    if (this.opts.hangCancel) await new Promise<void>(() => {});
  }
  async dispose() { this.disposed = true; }
}

/** Driver "mock": per-instance options via `options[instanceId]`; created adapters exposed in `adapters`. */
export function createMockDriver(options: Record<string, MockOptions> = {}) {
  const adapters = new Map<string, MockAdapter>();
  const def: DriverDefinition = {
    id: "mock", displayName: "Mock", executables: [],
    authMethods: [{ id: "mock", label: "Mock", mode: "local", compliance: "permitted", evidence: "tests" }],
    defaultAuthMethodId: "mock",
    createAdapter(instance: AgentInstanceConfig) {
      const a = new MockAdapter(instance.id, options[instance.id], instance);
      adapters.set(instance.id, a);
      return a;
    },
  };
  return { def, adapters, options };
}
