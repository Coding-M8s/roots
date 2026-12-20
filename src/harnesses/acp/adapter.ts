/**
 * Generic AgentAdapter on top of the shared ACP client. Parameterized per
 * driver (cursor / grok / opencode / acp) through AcpAdapterConfig.
 *
 * Account safety:
 *  - checkAuthAllowed() gates every spawn; blocked methods never start a child.
 *  - The selected method decides the env; other providers' keys are stripped
 *    by the per-driver buildEnv so there is no silent fallback.
 *  - Secrets only come from ctx.getSecret(), only go into child env.
 *  - No permission is ever auto-approved.
 */
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { acpAgentInfoDenylistReason, checkAuthAllowed } from "../../core/compliance.ts";
import type {
  AgentAdapter,
  AgentAvailability,
  AgentCapabilities,
  AgentCommand,
  AgentEvent,
  AgentEventBody,
  AgentInstanceConfig,
  AgentRequest,
  AgentSession,
  AuthMethodSpec,
  AuthStatus,
  DriverContext,
  DriverId,
  ModelInfo,
  QuestionAnswers,
  SessionOptions,
} from "../../core/types.ts";
import { AcpClient, acpMcpServers, buildPromptBlocks, spawnTransport, UpdateMapper, type AcpSessionInfo, type AcpTransport, type MappedEvent } from "./client.ts";
import { AsyncQueue, detectExecutable, findExecutable } from "../util.ts";

const DEFAULT_CANCEL_TIMEOUT_MS = 10_000;

/**
 * How to authenticate over ACP. `ifMissing` is what happens when the wanted id is not advertised in
 * `initialize`: "skip" (default), "force" (call authenticate anyway), or `{ fail }` (refuse with this message).
 */
export interface AcpAuthRequest {
  methodId: string;
  ifMissing?: "skip" | "force" | { fail: string };
  /** Sent as `_meta` on the authenticate request. */
  meta?: Record<string, unknown>;
}

/** JSON-RPC code the ACP SDK uses for "authentication required". */
const ACP_AUTH_REQUIRED = -32000;

export interface AcpAdapterConfig {
  driverId: DriverId;
  instance: AgentInstanceConfig;
  ctx: DriverContext;
  /** Candidate executable names (instance.executable overrides). */
  executables: string[];
  /** Build argv for the ACP server from the resolved executable. */
  command(exe: string): { command: string; args: string[] };
  /**
   * Child env overlay for the selected method. `undefined` removes a variable
   * inherited from the parent (used to prevent silent fallback to another
   * credential). `secret` is set only for methods with a secretName.
   */
  buildEnv(args: { method: AuthMethodSpec; secret?: string }): Promise<Record<string, string | undefined>> | Record<string, string | undefined>;
  /** More child env, only for the process that runs sessions. Throwing refuses the connection. */
  sessionEnv?(): Promise<Record<string, string>>;
  /** Runs before spawn (e.g. create an isolated home dir). */
  prepare?(method: AuthMethodSpec): Promise<void>;
  /** ACP authenticate methodId to call right after initialize, if the agent advertises it. */
  acpAuthMethodId?(method: AuthMethodSpec): string | AcpAuthRequest | undefined;
  /** Extra text for the "secret not set" message (e.g. how to switch to another method). */
  missingSecretHint?(method: AuthMethodSpec): string | undefined;
  /** Runs before spawn and in getAuthStatus (e.g. a CLI version gate). Returns a refusal message or null. */
  preflight?(exe: string, env: Record<string, string | undefined>, method: AuthMethodSpec): Promise<string | null>;
  /** Checks `agentInfo` from `initialize`. Returns a refusal message or null. */
  checkAgentInfo?(agentInfo: any): string | null;
  /** If set, an ACP "authentication required" error (-32000) is shown with this message. */
  authRequiredMessage?(method: AuthMethodSpec): string | undefined;
  /** Lightweight "am I logged in" probe for login-based methods. */
  loginCheck?(exe: string, env: Record<string, string | undefined>, method: AuthMethodSpec): Promise<{ ready: boolean; detail: string }>;
  /**
   * Model list from a documented non-session CLI command (e.g. `opencode models`). listModels() never
   * creates an ACP session: a session/new just to list models is a (possibly billable) agent call.
   */
  cliModels?(exe: string, env: Record<string, string | undefined>): Promise<ModelInfo[]>;
  /**
   * Per-driver model gate (e.g. OpenCode provider gate). Returns a refusal message, or null when the
   * model (undefined = agent default) may be used. Called before session creation / model switch
   * and before every turn.
   */
  gateModel?(modelId: string | undefined): Promise<string | null>;
  /** Mark/omit models the gate would refuse in the model list. */
  annotateModels?(models: ModelInfo[]): Promise<ModelInfo[]>;
  /**
   * Verify the ACTIVE credential matches the selected method after connect (e.g. cursor_api_key must not
   * silently run on a stored login). Returns a refusal message or null.
   */
  verifyAuth?(exe: string, env: Record<string, string | undefined>, method: AuthMethodSpec): Promise<string | null>;
  /** Account text for the screen only (e.g. OpenCode's provider logins). Failure means no account. */
  account?(): Promise<AuthStatus["account"]>;
  /** ms to wait after session/cancel before killing the child (default 10000). */
  cancelTimeoutMs?: number;
  versionArgs?: string[];
  /** Extra capability flags merged into getCapabilities().extensions. */
  extensions?: Record<string, unknown>;
  /** Test seam: replace process spawning. */
  transportFactory?(spec: { command: string; args: string[]; env: Record<string, string | undefined> }): AcpTransport;
}

interface NativeState {
  info: AcpSessionInfo;
  /** MCP servers left out of session/new because the agent has no http support. Reported once, by name. */
  skippedMcp?: string[];
}

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
function readImage(path: string): { data: string; mimeType: string } | undefined {
  const mimeType = IMAGE_MIME[extname(path).toLowerCase()];
  if (!mimeType) return undefined;
  try {
    if (statSync(path).size > MAX_IMAGE_BYTES) return undefined;
    return { data: readFileSync(path).toString("base64"), mimeType };
  } catch {
    return undefined;
  }
}

export class AcpAdapter implements AgentAdapter {
  readonly instanceId: string;
  readonly driverId: DriverId;

  private client: AcpClient | null = null;
  private connecting: Promise<AcpClient> | null = null;
  private modelCache: ModelInfo[] | null = null;
  /** Last reported cost of each native session, in USD. */
  private sessionCost = new Map<string, number>();
  private turnFailers = new Map<string, (msg: string) => void>();
  private currentEnv: Record<string, string | undefined> = {};
  /** Active turns by native session id: trigger a cancel (session/cancel + kill timer). */
  private activeCancels = new Map<string, () => void>();

  constructor(protected cfg: AcpAdapterConfig) {
    this.instanceId = cfg.instance.id;
    this.driverId = cfg.driverId;
  }

  private candidates(): string[] {
    return this.cfg.instance.executable ? [this.cfg.instance.executable] : this.cfg.executables;
  }

  async detect(): Promise<AgentAvailability> {
    return detectExecutable(this.candidates(), this.cfg.versionArgs ?? ["--version"]);
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    // Never spawns or authenticates: reports what the live connection advertised, if there is one.
    const client = this.client;
    const caps = client?.agentCapabilities ?? {};
    const models = this.modelCache ?? [];
    return {
      streaming: true,
      resume: caps.loadSession === true,
      modelSwitch: models.length > 0 || client !== null,
      modelSwitchMidSession: true,
      permissions: true,
      cancel: true,
      mcp: !!caps.mcpCapabilities && (caps.mcpCapabilities.http === true || caps.mcpCapabilities.sse === true),
      images: caps.promptCapabilities?.image === true,
      // Roots answers permission requests for the user, per access level; this agent never enforces it. "auto" needs an agent-side reviewer.
      accessLevels: ["ask", "edits", "full"],
      accessEnforcedBy: "roots",
      steer: false, // ACP documents no way to add input to a running prompt
      compact: client?.advertisesCompact === true,
      extensions: { ...this.cfg.extensions, acpAuthMethods: client?.authMethods.map((m) => m.id) },
    };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const st = await this.authStatus();
    if (!st.ready || !this.cfg.account) return st;
    const account = await this.cfg.account().catch(() => undefined);
    return account ? { ...st, account } : st;
  }

  private async authStatus(): Promise<AuthStatus> {
    const gate = checkAuthAllowed(this.cfg.instance);
    if (!gate.allowed) {
      return { ready: false, methodId: gate.method?.id, mode: gate.method?.mode ?? "unknown", detail: "Blocked by compliance policy", blockedReason: gate.reason };
    }
    const { method, mode } = gate;
    const refused = await this.preflightProblem(method);
    if (refused) return { ready: false, methodId: method.id, mode, detail: refused };
    if (method.secretName) {
      const secret = await this.cfg.ctx.getSecret(method.secretName);
      if (!secret) return { ready: false, methodId: method.id, mode, detail: `${method.secretName} not set (add it to the keychain or environment)${this.hint(method)}` };
      const exe = findExecutable(this.candidates());
      if (this.cfg.verifyAuth && exe) {
        try {
          const env = { ...(this.cfg.instance.env ?? {}), ...(await this.cfg.buildEnv({ method, secret })) };
          const problem = await this.cfg.verifyAuth(exe, env, method);
          if (problem) return { ready: false, methodId: method.id, mode, detail: problem };
        } catch (e) {
          return { ready: false, methodId: method.id, mode, detail: `auth check failed: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      return { ready: true, methodId: method.id, mode, detail: `${method.secretName} available` };
    }
    const exe = findExecutable(this.candidates());
    if (this.cfg.loginCheck && exe) {
      const env = await this.cfg.buildEnv({ method });
      try {
        const r = await this.cfg.loginCheck(exe, env, method);
        return { ready: r.ready, methodId: method.id, mode, detail: r.detail };
      } catch (e) {
        return { ready: false, methodId: method.id, mode, detail: `status check failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    return { ready: true, methodId: method.id, mode, detail: "auth verified on first prompt" };
  }

  private hint(method: AuthMethodSpec): string {
    const h = this.cfg.missingSecretHint?.(method);
    return h ? ` ${h}` : "";
  }

  /** Runs cfg.preflight with the child env. A throwing check refuses (fail closed). */
  private async preflightProblem(method: AuthMethodSpec): Promise<string | null> {
    if (!this.cfg.preflight) return null;
    const exe = findExecutable(this.candidates());
    if (!exe) return null;
    try {
      const env = { ...(this.cfg.instance.env ?? {}), ...(await this.cfg.buildEnv({ method })) };
      return await this.cfg.preflight(exe, env, method);
    } catch (e) {
      return `auth check failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /** True only if the current client process is alive and created or loaded this session id. */
  isSessionLive(session: AgentSession): boolean {
    return !!this.client && !this.client.hasExited && this.client.hasSession(session.nativeSessionId);
  }

  /** Show the driver's message for an ACP "authentication required" error. */
  private mapAuthError(e: unknown): Error {
    const gate = checkAuthAllowed(this.cfg.instance);
    const msg = gate.allowed ? this.cfg.authRequiredMessage?.(gate.method) : undefined;
    if (msg && (e as { code?: unknown } | null)?.code === ACP_AUTH_REQUIRED) return new Error(msg);
    return e instanceof Error ? e : new Error(String(e));
  }

  // ---- connection ---------------------------------------------------------

  protected async ensureClient(): Promise<AcpClient> {
    if (this.client && !this.client.hasExited) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<AcpClient> {
    const gate = checkAuthAllowed(this.cfg.instance);
    if (!gate.allowed) throw new Error(gate.reason);
    const { method } = gate;
    let secret: string | undefined;
    if (method.secretName) {
      secret = await this.cfg.ctx.getSecret(method.secretName);
      if (!secret) throw new Error(`${method.secretName} is not set; cannot use ${method.label}.${this.hint(method)}`);
    }
    const exe = findExecutable(this.candidates());
    if (!exe) throw new Error(`${this.cfg.executables[0]} is not installed (not found on PATH).`);
    const refused = await this.preflightProblem(method);
    if (refused) throw new Error(refused);
    await this.cfg.prepare?.(method);
    const env = {
      ...(this.cfg.instance.env ?? {}),
      ...(await this.cfg.buildEnv({ method, secret })),
      ...(await this.cfg.sessionEnv?.()),
    };
    this.currentEnv = env;
    const { command, args } = this.cfg.command(exe);
    const spec = { command, args, env };
    const transport = this.cfg.transportFactory ? this.cfg.transportFactory(spec) : spawnTransport(spec);
    const client = await AcpClient.start({ transport });
    if (this.cfg.driverId === "acp") {
      const denied = acpAgentInfoDenylistReason(client.agentInfo);
      if (denied) {
        client.dispose();
        throw new Error(denied);
      }
    }
    const badInfo = this.cfg.checkAgentInfo?.(client.agentInfo);
    if (badInfo) {
      client.dispose();
      throw new Error(badInfo);
    }
    if (this.cfg.verifyAuth && method.secretName) {
      let problem: string | null = null;
      try {
        problem = await this.cfg.verifyAuth(exe, env, method);
      } catch (e) {
        problem = `auth check failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (problem) {
        client.dispose();
        throw new Error(problem);
      }
    }
    // Authenticate via ACP only for the user's selected method.
    const raw = this.cfg.acpAuthMethodId?.(method);
    const want: AcpAuthRequest | undefined = typeof raw === "string" ? { methodId: raw } : raw;
    if (want) {
      const advertised = client.authMethods.some((m) => m.id === want.methodId);
      if (!advertised && typeof want.ifMissing === "object") {
        client.dispose();
        throw new Error(want.ifMissing.fail);
      }
      if (advertised || want.ifMissing === "force") {
        try {
          await client.authenticate(want.methodId, want.meta);
        } catch (e) {
          client.dispose();
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(`ACP authenticate(${want.methodId}) failed: ${msg}`);
        }
      }
    }
    client.onExit((msg) => {
      for (const fail of [...this.turnFailers.values()]) fail(msg);
    });
    this.client = client;
    return client;
  }

  // ---- models -------------------------------------------------------------

  async listModels(): Promise<ModelInfo[]> {
    const gate = checkAuthAllowed(this.cfg.instance);
    if (!gate.allowed) return [];
    // Never session/new here. Prefer models cached from a real session, else a documented
    // non-session CLI listing, else nothing (the picker shows what the real session reports).
    let models: ModelInfo[] = this.modelCache ?? [];
    if (!models.length && this.cfg.cliModels) {
      const exe = findExecutable(this.candidates());
      if (exe) {
        try {
          const secret = gate.method.secretName ? await this.cfg.ctx.getSecret(gate.method.secretName) : undefined;
          if (gate.method.secretName && !secret) return [];
          const env = { ...(this.cfg.instance.env ?? {}), ...(await this.cfg.buildEnv({ method: gate.method, secret })) };
          models = await this.cfg.cliModels(exe, env);
        } catch {}
      }
    }
    if (models.length) this.modelCache = models;
    if (!models.length) return [];
    if (this.cfg.annotateModels) {
      try {
        return await this.cfg.annotateModels(models);
      } catch {}
    }
    return models;
  }

  // ---- sessions -----------------------------------------------------------

  /** Connect early. This runs the same checks as a turn (ask rules included) and stops before `session/new`. */
  async warmUp(): Promise<void> { await this.ensureClient(); }

  async createSession(options: SessionOptions): Promise<AgentSession> {
    await this.assertModelAllowed(options.modelId);
    const client = await this.ensureClient();
    const mcp = acpMcpServers(options.mcpServers, client.agentCapabilities);
    const info = await client.newSession(options.cwd, mcp.servers).catch((e) => {
      throw this.mapAuthError(e);
    });
    if (info.models.length && !this.modelCache) this.modelCache = info.models;
    // If no model was selected the agent's default applies: gate that before any prompt.
    if (!options.modelId) await this.assertModelAllowed(info.currentModelId, true);
    const session = this.toSession(options, info, mcp.skipped);
    this.sessionCost.set(info.sessionId, 0);
    if (options.modelId && options.modelId !== info.currentModelId) await this.setModel(session, options.modelId);
    return session;
  }

  async resumeSession(nativeId: string, options: SessionOptions): Promise<AgentSession> {
    await this.assertModelAllowed(options.modelId);
    const client = await this.ensureClient();
    if (!client.canLoadSession) throw new Error(`${this.driverId} does not support resuming sessions (loadSession not advertised).`);
    // History is replayed as session/update notifications during load. Swallow
    // them: they are old turns, not new turn events.
    client.setSink(nativeId, {
      update: (u) => { if (u?.sessionUpdate === "usage_update" && u.cost?.currency === "USD") this.sessionCost.set(nativeId, u.cost.amount); },
      event: () => {},
    });
    let info: AcpSessionInfo;
    const mcp = acpMcpServers(options.mcpServers, client.agentCapabilities);
    try {
      info = await client.loadSession(nativeId, options.cwd, mcp.servers);
    } catch (e) {
      throw this.mapAuthError(e);
    } finally {
      client.setSink(nativeId, null);
    }
    if (!options.modelId) await this.assertModelAllowed(info.currentModelId, true);
    const session = this.toSession(options, info, mcp.skipped);
    if (options.modelId && options.modelId !== info.currentModelId) await this.setModel(session, options.modelId);
    return session;
  }

  private async assertModelAllowed(modelId: string | undefined, effective = false): Promise<void> {
    if (!this.cfg.gateModel) return;
    // Before session creation an unknown model is deferred to the post-creation check.
    if (!modelId && !effective) return;
    const refusal = await this.cfg.gateModel(modelId);
    if (refusal) throw new Error(refusal);
  }

  private toSession(options: SessionOptions, info: AcpSessionInfo, skippedMcp: string[] = []): AgentSession {
    const native: NativeState = { info, skippedMcp: skippedMcp.length ? skippedMcp : undefined };
    return {
      rootsSessionId: options.rootsSessionId,
      instanceId: this.instanceId,
      nativeSessionId: info.sessionId,
      cwd: options.cwd,
      modelId: info.currentModelId ?? options.modelId,
      mcpServers: options.mcpServers,
      native,
    };
  }

  async setModel(session: AgentSession, modelId: string): Promise<void> {
    await this.assertModelAllowed(modelId);
    const client = await this.ensureClient();
    const info = (session.native as NativeState | undefined)?.info;
    if (!info) throw new Error("session was not created by this adapter");
    await client.setModel(info, modelId);
    session.modelId = modelId;
  }

  // ---- execution ----------------------------------------------------------

  async *execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const turnId = request.turnId;
    const wrap = (body: AgentEventBody, meta?: Record<string, unknown>): AgentEvent => ({
      rootsSessionId: session.rootsSessionId,
      instanceId: this.instanceId,
      nativeSessionId: session.nativeSessionId,
      turnId,
      ts: Date.now(),
      meta: { driver: this.driverId, ...meta },
      ...body,
    });

    yield wrap({ type: "turn.started" });

    const gate = checkAuthAllowed(this.cfg.instance);
    if (!gate.allowed) {
      yield wrap({ type: "execution.error", message: gate.reason, recoverable: false });
      return;
    }
    if (this.cfg.gateModel) {
      let refusal: string | null;
      try {
        refusal = await this.cfg.gateModel(session.modelId);
      } catch (e) {
        refusal = `Model/provider check failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (refusal) {
        yield wrap({ type: "execution.error", message: refusal, recoverable: false });
        return;
      }
    }

    let client: AcpClient;
    try {
      client = await this.ensureClient();
    } catch (e) {
      yield wrap({ type: "execution.error", message: e instanceof Error ? e.message : String(e), recoverable: false });
      return;
    }

    type Item = { kind: "event"; ev: MappedEvent } | { kind: "forced_cancel" } | { kind: "done"; stop: string } | { kind: "error"; message: string; recoverable: boolean };
    const queue = new AsyncQueue<Item>();
    const mapper = new UpdateMapper(turnId);
    const sid = session.nativeSessionId;
    const costBefore = this.sessionCost.get(sid);
    let finished = false;

    client.setSink(sid, {
      update: (u) => {
        for (const ev of mapper.map(u)) {
          // The agent reports the cost of the whole session; Roots counts per turn. Without a starting point, give none.
          if (ev.body.type === "usage.updated" && ev.body.costUsd !== undefined) {
            this.sessionCost.set(sid, ev.body.costUsd);
            ev.body.costUsd = costBefore === undefined ? undefined : Math.max(0, ev.body.costUsd - costBefore);
          }
          queue.push({ kind: "event", ev });
        }
      },
      event: (ev) => queue.push({ kind: "event", ev }),
    });
    const failer = (message: string) => queue.push({ kind: "error", message, recoverable: false });
    this.turnFailers.set(sid, failer);

    // session/cancel, then kill the child if the agent has not wound the turn down in time.
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const requestCancel = () => {
      client.cancel(sid).catch(() => {});
      if (cancelTimer || finished) return;
      cancelTimer = setTimeout(() => {
        if (finished) return;
        if (this.client === client) this.client = null;
        client.dispose(); // SIGTERM (then SIGKILL) to the agent's process group
        queue.push({ kind: "forced_cancel" });
      }, this.cfg.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS);
    };
    this.activeCancels.set(sid, requestCancel);
    const onAbort = requestCancel;
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    // Said once per session: servers the agent cannot take (http without mcpCapabilities.http). Names only.
    const nat = session.native as NativeState | undefined;
    if (nat?.skippedMcp?.length) {
      queue.push({ kind: "event", ev: { body: { type: "reasoning.status", text: `MCP server skipped (the agent does not support http servers): ${nat.skippedMcp.join(", ")}` } } });
      nat.skippedMcp = undefined;
    }
    // A raw command goes verbatim: no handoff context, no attachments.
    const text = request.handoffContext && !request.rawCommand ? `${request.handoffContext}\n\n---\n\n${request.prompt}` : request.prompt;
    const content = request.rawCommand ? text : buildPromptBlocks(text, request.attachments, client.agentCapabilities, readImage);
    client.prompt(sid, content).then(
      (stop) => queue.push({ kind: "done", stop }),
      (err) => queue.push({ kind: "error", message: this.mapAuthError(err).message, recoverable: true }),
    );

    try {
      while (!finished) {
        const item = await queue.next();
        if (item.kind === "event") {
          yield wrap(item.ev.body, item.ev.meta);
          continue;
        }
        finished = true;
        for (const ev of mapper.finish()) yield wrap(ev.body, ev.meta);
        if (item.kind === "forced_cancel") {
          yield wrap({ type: "execution.cancelled" }, { forced: true });
        } else if (item.kind === "error") {
          if (signal.aborted) yield wrap({ type: "execution.cancelled" });
          else yield wrap({ type: "execution.error", message: item.message, recoverable: item.recoverable });
        } else if (item.stop === "cancelled" || signal.aborted) {
          yield wrap({ type: "execution.cancelled" }, { stopReason: item.stop });
        } else {
          const stopReason = item.stop === "max_tokens" ? "max_tokens" : item.stop === "refusal" ? "refusal" : item.stop === "end_turn" ? "end_turn" : "other";
          yield wrap({ type: "turn.completed", stopReason }, { acpStopReason: item.stop });
        }
      }
    } finally {
      finished = true;
      clearTimeout(cancelTimer);
      this.activeCancels.delete(sid);
      signal.removeEventListener("abort", onAbort);
      this.turnFailers.delete(sid);
      client.cancelQuestions(sid); // an open question must not outlive its turn
      client.setSink(sid, null);
    }
  }

  async answerQuestion(requestId: string, answers: QuestionAnswers | null): Promise<void> {
    if (!this.client || !this.client.answerQuestion(requestId, answers)) throw new Error(`no pending question ${requestId}`);
  }

  /** Commands the agent advertised in available_commands_update. Never starts a session. */
  async listCommands(cwd: string): Promise<AgentCommand[]> {
    return this.client?.commandsFor(cwd) ?? [];
  }

  /**
   * Answer a permission request. optionId must be one of the offered option ids, or
   * PERMISSION_CANCEL ("__cancel__") to answer with outcome "cancelled" (use this for auto-deny:
   * options of unknown ACP kind carry decision "cancel" and are never selected).
   */
  async respondToPermission(requestId: string, optionId: string): Promise<void> {
    if (!this.client || !this.client.respondPermission(requestId, optionId)) {
      throw new Error(`no pending permission request ${requestId}`);
    }
  }

  /** Same as respondToPermission(requestId, PERMISSION_CANCEL). */
  async cancelPermission(requestId: string): Promise<void> {
    if (!this.client || !this.client.cancelPermission(requestId)) throw new Error(`no pending permission request ${requestId}`);
  }

  async cancel(session: AgentSession): Promise<void> {
    const active = this.activeCancels.get(session.nativeSessionId);
    if (active) active(); // session/cancel + kill-after-timeout, emits execution.cancelled
    else await this.client?.cancel(session.nativeSessionId);
  }

  async dispose(): Promise<void> {
    this.client?.dispose();
    this.client = null;
  }

  /** Env used for the current child (names only are safe to show; values may be secret). */
  protected childEnv(): Record<string, string | undefined> {
    return this.currentEnv;
  }
}
