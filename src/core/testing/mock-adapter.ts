/** Deterministic adapter for tests only. Never registered by the CLI. */
import { PERMISSION_CANCELLED } from "../permissions.ts";
import type {
  AgentAdapter, AgentCapabilities, AgentEvent, AgentEventBody, AgentInstanceConfig, AgentRequest, AgentSession,
  AuthStatus, DriverDefinition, ModelInfo, SessionOptions,
} from "../types.ts";

export interface MockScript {
  deltas?: string[];
  tool?: { title: string; files?: string[] };
  /** Emit a permission request and wait for respondToPermission (or abort). */
  permission?: { title: string };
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
  private waiters = new Map<string, (optionId: string) => void>();

  constructor(readonly instanceId: string, private opts: MockOptions = {}, readonly config?: AgentInstanceConfig) {
    this.script = opts.script ?? { deltas: ["Hello ", "world"] };
  }

  async detect() { return { installed: true, executablePath: "/mock", version: "0" }; }
  async getCapabilities(): Promise<AgentCapabilities> {
    return { streaming: true, resume: this.opts.resume ?? true, modelSwitch: true, modelSwitchMidSession: true, permissions: true, cancel: true, mcp: false, images: false };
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
    if (this.script.lateNativeId) return { rootsSessionId: o.rootsSessionId, instanceId: this.instanceId, nativeSessionId: "", cwd: o.cwd, modelId: o.modelId, native: nativeSessionId };
    return { rootsSessionId: o.rootsSessionId, instanceId: this.instanceId, nativeSessionId, cwd: o.cwd, modelId: o.modelId };
  }
  async resumeSession(nativeId: string, o: SessionOptions): Promise<AgentSession> {
    this.resumed.push(nativeId);
    if (this.opts.resumeFails) throw new Error("no such native session");
    return { rootsSessionId: o.rootsSessionId, instanceId: this.instanceId, nativeSessionId: nativeId, cwd: o.cwd, modelId: o.modelId };
  }
  isSessionLive() { return this.alive; }
  async setModel(_s: AgentSession, modelId: string) { this.modelSet.push(modelId); }

  async *execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.received.push(request);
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
      });
      const optionId = await answer;
      this.waiters.delete(requestId);
      if (optionId === null) return yield ev({ type: "execution.cancelled" });
      yield ev({ type: "permission.resolved", requestId, decision: optionId === "allow" ? "allow_once" : optionId === PERMISSION_CANCELLED ? "cancel" : "deny", optionId });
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
