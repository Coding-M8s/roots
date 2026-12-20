/**
 * Shared ACP (Agent Client Protocol) client used by the cursor, grok, opencode
 * and generic acp drivers.
 *
 * Built on the official SDK (`client().connectWith(ndJsonStream(...))`; SDK 2.x
 * replaced `ClientSideConnection` with this builder API).
 *
 * Safety properties:
 *  - Advertises NO fs and NO terminal capability: the agent uses its own tools.
 *  - Permission requests are never answered automatically. They are surfaced as
 *    events and resolved only by `respondPermission` (or cancelled).
 *  - Child stderr goes to an in-memory ring buffer only; it is never logged here.
 *  - MCP server env/header values are sent to the agent only inside session/new|load; they are never logged or put in events.
 */
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { ClientContext, Stream } from "@agentclientprotocol/sdk";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type { AgentCommand, AgentEventBody, ModelInfo, PermissionDecision, PermissionOption, QuestionAnswers, SharedMcpServer, ToolKind } from "../../core/types.ts";
import { elicitationQuestions, type QuestionSet } from "../elicitation.ts";
import { SPAWN_GROUP_OPTS, terminateTree, trackChild } from "../proc.ts";

/**
 * Pass this as the optionId to respondToPermission() to answer an ACP permission
 * request with outcome {outcome:"cancelled"} (never selects an option id).
 */
export const PERMISSION_CANCEL = "__cancel__";

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface AcpTransport {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  /** Optional stderr stream, drained into the ring buffer. */
  stderr?: ReadableStream<Uint8Array>;
  /** Resolves with the exit code when the peer goes away. */
  exited: Promise<number | null>;
  kill(): void;
}

export interface SpawnOptions {
  command: string;
  args: string[];
  /** undefined values delete the variable from the child env. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Inherit the parent env as the base (default true). */
  inheritEnv?: boolean;
}

export function spawnTransport(opts: SpawnOptions): AcpTransport {
  const env: Record<string, string> = {};
  if (opts.inheritEnv !== false) {
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  // Secrets travel only through `env`, never argv.
  const proc = Bun.spawn([opts.command, ...opts.args], {
    cwd: opts.cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...SPAWN_GROUP_OPTS, // own process group so grandchildren can be signalled too
  });
  const untrack = trackChild(proc);
  void proc.exited.then(untrack);
  const stdin = new WritableStream<Uint8Array>({
    write(chunk) {
      proc.stdin.write(chunk);
      proc.stdin.flush();
    },
    close() {
      try {
        proc.stdin.end();
      } catch {}
    },
  });
  return {
    stdin,
    stdout: proc.stdout as ReadableStream<Uint8Array>,
    stderr: proc.stderr as ReadableStream<Uint8Array>,
    exited: proc.exited.then((c) => c ?? null),
    // SIGTERM to the process group, SIGKILL after 3s if still alive.
    kill: () => terminateTree(proc, proc.exited, 3000),
  };
}

// ---------------------------------------------------------------------------
// Pure mapping helpers (exported for tests)
// ---------------------------------------------------------------------------

export function mapToolKind(kind: string | null | undefined): ToolKind {
  switch (kind) {
    case "read":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "search":
      return "search";
    case "execute":
      return "execute";
    case "think":
      return "think";
    case "fetch":
      return "fetch";
    default:
      return "other";
  }
}

export function mapPermissionKind(kind: string): PermissionDecision {
  switch (kind) {
    case "allow_once":
      return "allow_once";
    case "allow_always":
      return "allow_always";
    case "reject_once":
    case "reject_always":
      return "deny";
    default:
      // Unknown kinds are neither allow nor reject: they map to "cancel" so auto-deny
      // answers the request with outcome "cancelled" instead of selecting the option id.
      return "cancel";
  }
}

export function mapPermissionOptions(options: Array<{ optionId: string; name: string; kind: string }>): PermissionOption[] {
  return options.map((o) => ({ id: o.optionId, label: o.name, decision: mapPermissionKind(o.kind) }));
}

function stringify(v: unknown, max = 4000): string | undefined {
  if (v === undefined || v === null) return undefined;
  let s: string;
  try {
    s = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return undefined;
  }
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function contentText(content: any): string | undefined {
  if (!content) return undefined;
  if (content.type === "text" && typeof content.text === "string") return content.text;
  return undefined;
}

/** Collect text output from ToolCallContent[] (+ rawOutput fallback). */
function toolOutput(update: any): string | undefined {
  const parts: string[] = [];
  for (const c of update.content ?? []) {
    if (c?.type === "content") {
      const t = contentText(c.content);
      if (t) parts.push(t);
    } else if (c?.type === "diff" && c.path) {
      parts.push(`diff: ${c.path}`);
    } else if (c?.type === "terminal" && c.terminalId) {
      parts.push(`terminal: ${c.terminalId}`);
    }
  }
  if (parts.length) return parts.join("\n");
  return stringify(update.rawOutput);
}

function locationFiles(update: any): string[] {
  const files = new Set<string>();
  for (const l of update.locations ?? []) if (typeof l?.path === "string") files.add(l.path);
  for (const c of update.content ?? []) if (c?.type === "diff" && typeof c.path === "string") files.add(c.path);
  return [...files];
}

export interface MappedEvent {
  body: AgentEventBody;
  meta?: Record<string, unknown>;
}

/** Per-prompt state used to turn ACP chunk streams into normalized events. */
export class UpdateMapper {
  private seq = 0;
  private current: { id: string; auto: boolean } | null = null;
  private text = new Map<string, string>();
  private tools = new Map<string, { files: Set<string>; started: boolean }>();

  constructor(private turnKey: string) {}

  /** Map one session/update payload to zero or more events. */
  map(update: any): MappedEvent[] {
    const out: MappedEvent[] = [];
    const kind = update?.sessionUpdate as string | undefined;
    switch (kind) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (text === undefined) break; // images/audio etc. are not rendered
        const id = this.messageId(update.messageId);
        this.text.set(id, (this.text.get(id) ?? "") + text);
        out.push({ body: { type: "message.delta", messageId: id, text }, meta: { acpUpdate: kind } });
        break;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        this.current = null;
        if (text) out.push({ body: { type: "reasoning.status", text }, meta: { acpUpdate: kind } });
        break;
      }
      case "plan": {
        this.current = null;
        const entries: any[] = update.entries ?? [];
        const text = entries.map((e) => `[${e.status ?? "pending"}] ${e.content}`).join("\n");
        if (text) out.push({ body: { type: "reasoning.status", text: `Plan:\n${text}` }, meta: { acpUpdate: kind } });
        break;
      }
      case "tool_call": {
        this.current = null;
        const id = String(update.toolCallId);
        const files = locationFiles(update);
        this.tools.set(id, { files: new Set(files), started: true });
        out.push({
          body: {
            type: "tool.started",
            toolCallId: id,
            kind: mapToolKind(update.kind),
            title: update.title ?? update.name ?? "tool",
            input: stringify(update.rawInput),
          },
          meta: { toolCallId: id, acpKind: update.kind, acpStatus: update.status },
        });
        // A tool_call may already be terminal.
        if (update.status === "completed" || update.status === "failed") out.push(this.complete(id, update));
        break;
      }
      case "tool_call_update": {
        this.current = null;
        const id = String(update.toolCallId);
        let st = this.tools.get(id);
        if (!st) {
          st = { files: new Set(), started: true };
          this.tools.set(id, st);
          out.push({
            body: {
              type: "tool.started",
              toolCallId: id,
              kind: mapToolKind(update.kind),
              title: update.title ?? "tool",
              input: stringify(update.rawInput),
            },
            meta: { toolCallId: id, acpKind: update.kind, synthesized: true },
          });
        }
        for (const f of locationFiles(update)) st.files.add(f);
        if (update.status === "completed" || update.status === "failed") {
          out.push(this.complete(id, update));
        } else {
          out.push({
            body: {
              type: "tool.updated",
              toolCallId: id,
              status: update.status === "in_progress" ? "running" : update.status === "pending" ? "pending" : undefined,
              output: toolOutput(update),
              title: update.title ?? undefined,
            },
            meta: { toolCallId: id, acpStatus: update.status },
          });
        }
        break;
      }
      case "usage_update": {
        const cost = update.cost;
        out.push({
          body: {
            type: "usage.updated",
            // `used` is what the context holds now, `size` its limit; both are session state, not this turn's tokens.
            contextTokens: typeof update.used === "number" ? update.used : undefined,
            contextWindow: typeof update.size === "number" ? update.size : undefined,
            costUsd: cost && cost.currency === "USD" ? cost.amount : undefined,
          },
          meta: { contextUsed: update.used, contextSize: update.size },
        });
        break;
      }
      case "session_info_update": {
        if (update.title) out.push({ body: { type: "session.updated", title: update.title }, meta: { acpUpdate: kind } });
        break;
      }
      default:
        // user_message_chunk, current_mode_update, available_commands_update,
        // config_option_update, notices, ... : intentionally not surfaced as events.
        break;
    }
    return out;
  }

  private complete(id: string, update: any): MappedEvent {
    const st = this.tools.get(id);
    for (const f of locationFiles(update)) st?.files.add(f);
    const files = st ? [...st.files] : [];
    return {
      body: {
        type: "tool.completed",
        toolCallId: id,
        status: update.status === "failed" ? "failed" : "completed",
        output: toolOutput(update),
        files: files.length ? files : undefined,
      },
      meta: { toolCallId: id, acpStatus: update.status },
    };
  }

  private messageId(native?: string | null): string {
    if (native) {
      this.current = { id: native, auto: false };
      return native;
    }
    if (!this.current || !this.current.auto) this.current = { id: `${this.turnKey}-m${++this.seq}`, auto: true };
    return this.current.id;
  }

  /** message.completed events for everything streamed this prompt. */
  finish(): MappedEvent[] {
    const out: MappedEvent[] = [];
    for (const [id, text] of this.text) out.push({ body: { type: "message.completed", messageId: id, text } });
    this.text.clear();
    return out;
  }
}

/** Files an ACP tool call lists: locations plus diff content paths. Undefined when it lists none. */
function listedPaths(tc: any): string[] | undefined {
  const out = new Set<string>();
  for (const l of tc?.locations ?? []) if (typeof l?.path === "string" && l.path) out.add(l.path);
  for (const c of tc?.content ?? []) if (c?.type === "diff" && typeof c.path === "string" && c.path) out.add(c.path);
  return out.size ? [...out] : undefined;
}

/**
 * Roots MCP servers -> ACP `mcpServers`. Stdio always; http only when the agent advertises mcpCapabilities.http.
 * `skipped` holds the names of servers that were left out (names only, never values).
 */
export function acpMcpServers(list: SharedMcpServer[] | undefined, caps: any): { servers: any[]; skipped: string[] } {
  const servers: any[] = [];
  const skipped: string[] = [];
  for (const s of list ?? []) {
    if ("command" in s) servers.push({ name: s.name, command: s.command, args: s.args, env: Object.entries(s.env).map(([name, value]) => ({ name, value })) });
    else if (caps?.mcpCapabilities?.http === true) servers.push({ type: "http", name: s.name, url: s.url, headers: Object.entries(s.headers).map(([name, value]) => ({ name, value })) });
    else skipped.push(s.name);
  }
  return { servers, skipped };
}

/** Prompt content blocks. Images are inlined only when the agent advertised promptCapabilities.image; other attachments are paths in the text. */
export function buildPromptBlocks(text: string, attachments: import("../../core/types.ts").Attachment[] | undefined, caps: any, readImage: (path: string) => { data: string; mimeType: string } | undefined): any[] {
  const blocks: any[] = [];
  const paths: string[] = [];
  for (const a of attachments ?? []) {
    const img = a.kind === "image" && caps?.promptCapabilities?.image === true ? readImage(a.path) : undefined;
    if (img) blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    else paths.push(a.path);
  }
  const full = paths.length ? `${text}\n\nAttached files:\n${paths.map((p) => `- ${p}`).join("\n")}` : text;
  return [{ type: "text", text: full }, ...blocks];
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface AcpSessionInfo {
  sessionId: string;
  models: ModelInfo[];
  currentModelId?: string;
  /** How a model change is applied for this session. */
  modelControl?: { kind: "config"; configId: string } | { kind: "set_model" };
  raw: any;
}

export interface SessionSink {
  /** Raw session/update payload (history replay during load also arrives here). */
  update(update: any): void;
  /** Client-originated events (permission.requested / permission.resolved). */
  event(ev: MappedEvent): void;
}

export interface PendingPermission {
  requestId: string;
  sessionId: string;
  options: PermissionOption[];
  resolve: (outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string }) => void;
}

export interface AcpClientInit {
  transport: AcpTransport;
  clientName?: string;
  clientVersion?: string;
  stderrLimit?: number;
}

export class AcpClient {
  agentCapabilities: any = {};
  authMethods: Array<{ id: string; name: string; description?: string | null }> = [];
  agentInfo: any;
  protocolVersion = 0;

  private ctx!: ClientContext;
  private closeSignal!: () => void;
  private sinks = new Map<string, SessionSink>();
  private permissions = new Map<string, PendingPermission>();
  private permSeq = 0;
  private questions = new Map<string, { sessionId: string; set: QuestionSet; url: boolean; resolve: (r: any) => void }>();
  private qSeq = 0;
  /** Kind and listed paths of tool calls seen so far, to fill permission requests that carry less. */
  private toolInfo = new Map<string, { kind?: string; paths?: string[] }>();
  private sessionCwd = new Map<string, string>();
  /** Commands the agent advertised, per session (available_commands_update). */
  private commandsBySession = new Map<string, AgentCommand[]>();
  private stderrChunks: string[] = [];
  private stderrBytes = 0;
  private stderrLimit: number;
  private disposed = false;
  /** Session ids this process created or loaded. Cleared when the process exits or is disposed. */
  private liveSessions = new Set<string>();
  private exitError: string | undefined;
  readonly exited: Promise<void>;
  private onExitHandlers: Array<(msg: string) => void> = [];

  private constructor(private transport: AcpTransport, init: AcpClientInit) {
    this.stderrLimit = init.stderrLimit ?? 16 * 1024;
    this.exited = transport.exited.then((code) => {
      if (!this.disposed) {
        this.exitError = `agent process exited${code === null ? "" : ` with code ${code}`}`;
        this.liveSessions.clear();
        const tail = this.stderrTail();
        const msg = tail ? `${this.exitError}: ${tail.split("\n").slice(-3).join(" | ")}` : this.exitError;
        this.failAllPermissions();
        this.cancelQuestions();
        for (const h of this.onExitHandlers) h(msg);
      }
    });
    if (transport.stderr) void this.drainStderr(transport.stderr);
  }

  static async start(init: AcpClientInit): Promise<AcpClient> {
    const self = new AcpClient(init.transport, init);
    const stream: Stream = ndJsonStream(init.transport.stdin, init.transport.stdout);
    const app = acpClient({ name: init.clientName ?? "roots" });
    app.onRequest("session/request_permission", (c) => self.handlePermission(c.params));
    app.onRequest("fs/read_text_file", () => {
      throw new Error("fs capability not offered");
    });
    app.onRequest("fs/write_text_file", () => {
      throw new Error("fs capability not offered");
    });
    app.onRequest("terminal/create", () => {
      throw new Error("terminal capability not offered");
    });
    app.onRequest("elicitation/create", (c) => self.handleElicitation(c.params));
    app.onNotification("session/update", (c) => self.handleUpdate(c.params));

    const ready = new Promise<void>((resolve, reject) => {
      const done = new Promise<void>((res) => {
        self.closeSignal = res;
      });
      app
        .connectWith(stream, async (ctx) => {
          self.ctx = ctx;
          try {
            const res: any = await ctx.request("initialize", {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {}, url: {} } },
              clientInfo: { name: init.clientName ?? "roots", title: "Roots", version: init.clientVersion ?? "0.1.0" },
            });
            self.agentCapabilities = res?.agentCapabilities ?? {};
            self.authMethods = res?.authMethods ?? [];
            self.agentInfo = res?.agentInfo;
            self.protocolVersion = res?.protocolVersion ?? 0;
            resolve();
          } catch (e) {
            reject(e);
            return;
          }
          await Promise.race([done, self.exited]);
        })
        .catch((e) => {
          if (!self.disposed) reject(e);
        });
      self.exited.then(() => reject(new Error(self.exitError ?? "agent process exited during initialize")));
    });
    try {
      await ready;
    } catch (e) {
      self.dispose();
      const tail = self.stderrTail();
      const base = e instanceof Error ? e.message : String(e);
      throw new Error(tail ? `${base} (stderr: ${tail.split("\n").slice(-3).join(" | ")})` : base);
    }
    return self;
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Register a callback for unexpected child exit. */
  onExit(cb: (message: string) => void): void {
    if (this.exitError) cb(this.exitError);
    else this.onExitHandlers.push(cb);
  }

  get hasExited(): boolean {
    return this.exitError !== undefined;
  }

  stderrTail(): string {
    return this.stderrChunks.join("");
  }

  private async drainStderr(s: ReadableStream<Uint8Array>) {
    const dec = new TextDecoder();
    try {
      for await (const chunk of s as any as AsyncIterable<Uint8Array>) {
        const t = dec.decode(chunk, { stream: true });
        this.stderrChunks.push(t);
        this.stderrBytes += t.length;
        while (this.stderrBytes > this.stderrLimit && this.stderrChunks.length > 1) {
          this.stderrBytes -= this.stderrChunks.shift()!.length;
        }
      }
    } catch {}
  }

  /** True while this process is alive and created or loaded `sessionId`. */
  hasSession(sessionId: string): boolean {
    return !this.disposed && !this.hasExited && this.liveSessions.has(sessionId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.liveSessions.clear();
    this.failAllPermissions();
    this.cancelQuestions();
    try {
      this.closeSignal?.();
    } catch {}
    this.transport.kill();
  }

  // ---- ACP requests -------------------------------------------------------

  async authenticate(methodId: string, meta?: Record<string, unknown>): Promise<void> {
    await this.ctx.request("authenticate", meta ? { methodId, _meta: meta } : { methodId });
  }

  async newSession(cwd: string, mcpServers: any[] = []): Promise<AcpSessionInfo> {
    const res: any = await this.ctx.request("session/new", { cwd, mcpServers });
    this.sessionCwd.set(res.sessionId, cwd);
    if (!this.disposed && !this.hasExited) this.liveSessions.add(res.sessionId);
    return { sessionId: res.sessionId, ...extractModels(res), raw: res };
  }

  get canLoadSession(): boolean {
    return this.agentCapabilities?.loadSession === true;
  }

  async loadSession(sessionId: string, cwd: string, mcpServers: any[] = []): Promise<AcpSessionInfo> {
    if (!this.canLoadSession) throw new Error("agent does not advertise loadSession");
    this.sessionCwd.set(sessionId, cwd);
    const res: any = await this.ctx.request("session/load", { sessionId, cwd, mcpServers });
    if (!this.disposed && !this.hasExited) this.liveSessions.add(sessionId);
    return { sessionId, ...extractModels(res ?? {}), raw: res };
  }

  async prompt(sessionId: string, content: string | any[]): Promise<string> {
    const res: any = await this.ctx.request("session/prompt", {
      sessionId,
      prompt: typeof content === "string" ? [{ type: "text", text: content }] : content,
    });
    return res?.stopReason ?? "end_turn";
  }

  async cancel(sessionId: string): Promise<void> {
    // Pending permission prompts for this session are answered "cancelled" first,
    // as required by the protocol.
    for (const p of [...this.permissions.values()]) if (p.sessionId === sessionId) p.resolve({ outcome: "cancelled" });
    this.cancelQuestions(sessionId);
    await this.ctx.notify("session/cancel", { sessionId });
  }

  async setModel(info: Pick<AcpSessionInfo, "sessionId" | "modelControl">, modelId: string): Promise<void> {
    const mc = info.modelControl;
    if (!mc) throw new Error("agent does not support switching models");
    if (mc.kind === "config") {
      await this.ctx.request("session/set_config_option", { sessionId: info.sessionId, configId: mc.configId, value: modelId });
    } else {
      await this.ctx.request("session/set_model", { sessionId: info.sessionId, modelId });
    }
  }

  // ---- sinks & permissions ------------------------------------------------

  /** Attach (or detach with null) the event consumer for a session. */
  setSink(sessionId: string, sink: SessionSink | null): void {
    if (sink) this.sinks.set(sessionId, sink);
    else this.sinks.delete(sessionId);
  }

  respondPermission(requestId: string, optionId: string): boolean {
    const p = this.permissions.get(requestId);
    if (!p) return false;
    const chosen = p.options.find((o) => o.id === optionId);
    if (optionId === PERMISSION_CANCEL || !chosen || chosen.decision === "cancel") {
      p.resolve({ outcome: "cancelled" }); // unknown / unknown-kind option: never guess
    } else {
      p.resolve({ outcome: "selected", optionId });
    }
    return true;
  }

  /** Answer a pending permission request with outcome "cancelled". */
  cancelPermission(requestId: string): boolean {
    return this.respondPermission(requestId, PERMISSION_CANCEL);
  }

  private failAllPermissions() {
    for (const p of [...this.permissions.values()]) p.resolve({ outcome: "cancelled" });
  }

  /** Commands the agent advertised for sessions in `cwd` (most recent update wins). */
  commandsFor(cwd: string): AgentCommand[] | undefined {
    let found: AgentCommand[] | undefined;
    for (const [sid, cmds] of this.commandsBySession) if (this.sessionCwd.get(sid) === cwd) found = cmds;
    return found;
  }
  /** True if any session advertised a "compact" command. */
  get advertisesCompact(): boolean {
    for (const cmds of this.commandsBySession.values()) if (cmds.some((c) => c.name === "compact")) return true;
    return false;
  }

  /** Answer open elicitations (for one session, or all) with "cancel". */
  cancelQuestions(sessionId?: string): void {
    for (const [id, q] of [...this.questions]) if (!sessionId || q.sessionId === sessionId) this.settleQuestion(id, { action: "cancel" }, false);
  }

  private settleQuestion(requestId: string, response: any, answered: boolean): boolean {
    const q = this.questions.get(requestId);
    if (!q) return false;
    this.questions.delete(requestId);
    this.sinks.get(q.sessionId)?.event({ body: { type: "question.resolved", requestId, answered } });
    q.resolve(response);
    return true;
  }

  /** Resolve a pending elicitation. null dismisses it (decline). Returns false if there is none. */
  answerQuestion(requestId: string, answers: QuestionAnswers | null): boolean {
    const q = this.questions.get(requestId);
    if (!q) return false;
    if (!answers) return this.settleQuestion(requestId, { action: "decline" }, false);
    if (q.url) return this.settleQuestion(requestId, answers.url?.[0] === "I opened it" ? { action: "accept" } : { action: "decline" }, answers.url?.[0] === "I opened it");
    return this.settleQuestion(requestId, { action: "accept", content: q.set.content(answers) }, true);
  }

  private handleElicitation(params: any): Promise<any> {
    const sessionId: string | undefined = params?.sessionId;
    const sink = sessionId ? this.sinks.get(sessionId) : undefined;
    if (!sessionId || !sink) return Promise.resolve({ action: "cancel" }); // nobody to ask
    const requestId = `acp-q-${++this.qSeq}`;
    const title = typeof params.message === "string" ? params.message : undefined;
    let set: QuestionSet;
    let url = false;
    if (params.mode === "form") set = elicitationQuestions(params.requestedSchema);
    else if (params.mode === "url" && typeof params.url === "string") {
      url = true;
      set = { questions: [{ id: "url", text: `${params.message ?? "Open this URL"}\n${params.url}`, options: [{ label: "I opened it" }, { label: "Decline" }], allowText: false }], content: () => ({}) };
    } else return Promise.resolve({ action: "decline" });
    if (!set.questions.length) return Promise.resolve({ action: "decline" });
    return new Promise((resolve) => {
      this.questions.set(requestId, { sessionId, set, url, resolve });
      sink.event({ body: { type: "question.requested", requestId, title, questions: set.questions }, meta: { elicitation: params.mode } });
    });
  }

  private recordTool(sessionId: string, update: any): void {
    const id = update?.toolCallId;
    if (id === undefined || id === null) return;
    const key = `${sessionId}:${id}`;
    const prev = this.toolInfo.get(key) ?? {};
    this.toolInfo.set(key, { kind: update.kind ?? prev.kind, paths: listedPaths(update) ?? prev.paths });
    if (this.toolInfo.size > 2000) this.toolInfo.delete(this.toolInfo.keys().next().value!);
  }

  private handleUpdate(params: any): void {
    const u = params?.update;
    if (u?.sessionUpdate === "available_commands_update" && typeof params.sessionId === "string") {
      this.commandsBySession.set(
        params.sessionId,
        (Array.isArray(u.availableCommands) ? u.availableCommands : []).filter((c: any) => typeof c?.name === "string").map((c: any) => ({ name: String(c.name).replace(/^\//, ""), description: c.description || undefined, kind: "command" as const })),
      );
    }
    if ((u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update") && typeof params.sessionId === "string") this.recordTool(params.sessionId, u);
    const sink = this.sinks.get(params?.sessionId);
    if (!sink) return;
    sink.update(params.update);
  }

  private handlePermission(params: any): Promise<any> {
    const sink = this.sinks.get(params.sessionId);
    if (!sink) return Promise.resolve({ outcome: { outcome: "cancelled" } }); // nobody to ask: deny
    const requestId = `acp-perm-${++this.permSeq}`;
    const options = mapPermissionOptions(params.options ?? []);
    const tc = params.toolCall ?? {};
    const earlier = this.toolInfo.get(`${params.sessionId}:${tc.toolCallId}`);
    const acpKind: string | undefined = tc.kind ?? earlier?.kind;
    const toolKind = acpKind ? mapToolKind(acpKind) : undefined;
    // Paths only for plain edits/deletes where the agent lists the files. Anything else (a move, an execute, no list) stays undefined.
    let paths: string[] | undefined;
    if (acpKind === "edit" || acpKind === "delete") {
      // Everything named in either place: an edit counts as inside the project only if all of them are.
      const all = new Set([...(listedPaths(tc) ?? []), ...(earlier?.paths ?? [])]);
      const raw = all.size ? [...all] : undefined;
      const cwd = this.sessionCwd.get(params.sessionId);
      if (raw && (cwd || raw.every((p) => isAbsolute(p)))) paths = raw.map((p) => (isAbsolute(p) ? p : resolvePath(cwd!, p)));
    }
    return new Promise((resolveResp) => {
      let settled = false;
      const pending: PendingPermission = {
        requestId,
        sessionId: params.sessionId,
        options,
        resolve: (outcome) => {
          if (settled) return;
          settled = true;
          this.permissions.delete(requestId);
          const chosen = outcome.outcome === "selected" ? options.find((o) => o.id === outcome.optionId) : undefined;
          sink.event({
            body: {
              type: "permission.resolved",
              requestId,
              decision: chosen ? chosen.decision : "cancel",
              optionId: chosen?.id,
            },
          });
          resolveResp({ outcome });
        },
      };
      this.permissions.set(requestId, pending);
      sink.event({
        body: {
          type: "permission.requested",
          requestId,
          toolCallId: tc.toolCallId ? String(tc.toolCallId) : undefined,
          title: tc.title ?? "Permission requested",
          detail: stringify(tc.rawInput, 2000),
          options,
          toolKind,
          paths,
        },
        meta: { toolCallId: tc.toolCallId, acpToolKind: tc.kind },
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Model discovery from session/new | session/load responses
// ---------------------------------------------------------------------------

export function extractModels(res: any): Pick<AcpSessionInfo, "models" | "currentModelId" | "modelControl"> {
  // 1) configOptions with category "model" (stable, preferred)
  for (const opt of res?.configOptions ?? []) {
    if (opt?.category === "model" && opt.type === "select") {
      const flat: any[] = [];
      for (const o of opt.options ?? []) {
        if (Array.isArray(o.options)) flat.push(...o.options);
        else flat.push(o);
      }
      return {
        models: flat.map((o) => ({
          id: String(o.value),
          displayName: o.name ?? String(o.value),
          description: o.description ?? undefined,
          isDefault: o.value === opt.currentValue,
        })),
        currentModelId: opt.currentValue,
        modelControl: { kind: "config", configId: opt.id },
      };
    }
  }
  // 2) unstable SessionModelState
  const ms = res?.models;
  if (ms && Array.isArray(ms.availableModels)) {
    return {
      models: ms.availableModels.map((m: any) => ({
        id: String(m.modelId),
        displayName: m.name ?? String(m.modelId),
        description: m.description ?? undefined,
        isDefault: m.modelId === ms.currentModelId,
      })),
      currentModelId: ms.currentModelId,
      modelControl: { kind: "set_model" },
    };
  }
  return { models: [] };
}
