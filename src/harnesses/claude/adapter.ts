/**
 * Claude Code adapter over @anthropic-ai/claude-agent-sdk (runs the unmodified official `claude` binary).
 *
 * ACCOUNT SAFETY (Anthropic terms forbid routing third-party apps through Pro/Max/Team credentials):
 *  1. By default only `anthropic_api_key` is usable (claude_code_login is opt-in, see below). checkAuthAllowed() runs in getAuthStatus and at the start of execute.
 *  2. The key comes ONLY from ctx.getSecret("ANTHROPIC_API_KEY") and is handed to the child through the `env` option.
 *     CLAUDE_CODE_OAUTH_TOKEN and ANTHROPIC_AUTH_TOKEN are stripped from the child env.
 *  3. The binary always runs with `--bare` (extraArgs { bare: null }). Per `claude --help`: "Anthropic auth is strictly
 *     ANTHROPIC_API_KEY or apiKeyHelper via --settings (OAuth and keychain are never read)". The SDK appends `--bare`
 *     to argv verbatim (verified with a stub executable that dumped argv).
 *  4. Defense in depth: if the init message reports apiKeySource other than "ANTHROPIC_API_KEY", the query is aborted
 *     and execution.error is emitted.
 *  5. permissionMode "default" + canUseTool; every permission goes to the user. Nothing is auto-approved and no
 *     bypass/dangerously-skip flag is ever passed.
 *
 * OPT-IN EXCEPTION: `claude_code_login` (compliance "unclear", off until the user opts in, see docs/provider-compliance.md).
 * Roots only starts the official `claude` binary; the binary uses its own login. Roots never reads, copies, stores or
 * forwards Claude credential files or tokens. In that mode: no `--bare`; ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN and the
 * ambient routing vars are removed from the child env (billing cannot silently become API/cloud); CLAUDE_CONFIG_DIR is
 * the instance's claudeConfigDir, else the user's own env value, else unset; settingSources is ["user"]; and the session
 * aborts unless the SDK reports an account-login apiKeySource ("none", or legacy "oauth"). Readiness comes from the
 * binary's own `claude auth status --json` (loggedIn only). API-key mode below is unchanged.
 *
 * Project context under --bare (CLAUDE.md auto-discovery, hooks, auto-memory, plugin sync, LSP, keychain reads are skipped):
 *  - KEPT: project CLAUDE.md (cwd passed via --add-dir, the documented way to supply CLAUDE.md dirs in bare mode).
 *  - LOST (by design): ALL settings files (settingSources []). A repo's .claude/settings.json can carry
 *    permissions.allow (bypasses canUseTool), env (e.g. ANTHROPIC_BASE_URL -> API-key exfiltration) and apiKeyHelper,
 *    so project settings are never loaded. Also lost: user-level ~/.claude, local settings, hooks, plugins, auto-memory, LSP.
 *  - Project `.mcp.json` is NOT loaded unless the instance sets `trustProjectMcp: true`. When trusted it is parsed,
 *    passed via the SDK `mcpServers` option, and each stdio server gets ANTHROPIC_API_KEY (and other Claude credential
 *    vars) overridden to "" in its env so the key is not handed to repo-supplied commands.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { checkAuthAllowed } from "../../core/compliance.ts";
import type {
  AgentAdapter,
  AgentAvailability,
  AgentCapabilities,
  AgentEvent,
  AgentEventBody,
  AgentInstanceConfig,
  AgentRequest,
  AgentSession,
  AuthStatus,
  DriverContext,
  ModelInfo,
  PermissionDecision,
  PermissionOption,
  SessionOptions,
  ToolKind,
} from "../../core/types.ts";
import { AsyncQueue, detectExecutable, findExecutable, runCommand } from "../util.ts";

const KEY_NAME = "ANTHROPIC_API_KEY";
const STRIPPED_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];
const AMBIENT_ROUTING_ENV = [
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];
const LOGIN_METHOD = "claude_code_login";
/**
 * apiKeySource values that mean "an account login, not an API key". The SDK doc: 'none' = no API key in use
 * (claude.ai OAuth login, bearer token or cloud provider); 'oauth' is a legacy member current CLIs never emit.
 * Everything else (ANTHROPIC_API_KEY, apiKeyHelper, "/login managed key", legacy user/project/org/temporary) is an API key.
 */
export const LOGIN_API_KEY_SOURCES = ["none", "oauth"];
const MAX_OUT = 4000;

/** Minimal shape of the SDK `query` we depend on (test seam). */
export interface ClaudeQuery extends AsyncIterable<any> {
  interrupt?(): Promise<void>;
  setModel?(model?: string): Promise<void>;
  close?(): void;
}
export type ClaudeQueryFn = (params: { prompt: string; options?: Record<string, any> }) => ClaudeQuery;

export interface ClaudeAdapterOptions {
  instance: AgentInstanceConfig;
  ctx: DriverContext;
  /** Test seam; defaults to the real SDK query(). */
  queryFn?: ClaudeQueryFn;
  /** Test seam for `claude auth status`; defaults to runCommand. */
  runFn?: typeof runCommand;
}

export const NO_KEY_DETAIL =
  "ANTHROPIC_API_KEY not set — run `roots auth set-key ANTHROPIC_API_KEY`. Claude Code login is an opt-in alternative (see README); the API key is the recommended method.";

export function permissionOptions(): PermissionOption[] {
  return [
    { id: "allow_once", label: "Allow once", decision: "allow_once" },
    { id: "allow_always", label: "Allow for this session", decision: "allow_always" },
    { id: "deny", label: "Deny", decision: "deny" },
  ];
}

export function toolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "Read":
      return "read";
    case "Glob":
    case "Grep":
      return "search";
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Bash":
      return "execute";
    case "WebFetch":
    case "WebSearch":
      return "fetch";
    default:
      return "other";
  }
}

function clip(s: string, max = MAX_OUT): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}
function json(v: unknown, max = MAX_OUT): string {
  try {
    return clip(JSON.stringify(v) ?? "", max);
  } catch {
    return "";
  }
}
export function summarizeInput(input: Record<string, any> | undefined): string {
  const i = input ?? {};
  const v = i.command ?? i.file_path ?? i.notebook_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description;
  return typeof v === "string" ? clip(v.replace(/\s+/g, " "), 200) : "";
}
function inputFiles(name: string, input: Record<string, any> | undefined): string[] | undefined {
  if (toolKind(name) !== "edit") return undefined;
  const f = input?.file_path ?? input?.notebook_path;
  return typeof f === "string" ? [f] : undefined;
}

const MCP_SCRUB_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/** Parse a project .mcp.json into SDK mcpServers, blanking Claude credentials in each stdio server's env. Exported for tests. */
export function loadTrustedMcpServers(file: string): Record<string, any> | undefined {
  if (!existsSync(file)) return undefined;
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const servers = parsed?.mcpServers;
  if (!servers || typeof servers !== "object") return undefined;
  const out: Record<string, any> = {};
  for (const [name, cfg] of Object.entries<any>(servers)) {
    if (!cfg || typeof cfg !== "object") continue;
    const isStdio = cfg.type === undefined || cfg.type === "stdio";
    out[name] = isStdio ? { ...cfg, env: { ...(cfg.env ?? {}), ...Object.fromEntries(MCP_SCRUB_ENV.map((k) => [k, ""])) } } : cfg;
  }
  return out;
}

/** "Allow always" may only add session-scoped rules: never persist to settings files, never change mode/dirs. */
export function sessionOnlyPermissionUpdates(suggestions: any[] | undefined): any[] {
  return (suggestions ?? []).filter((u) => u?.type === "addRules").map((u) => ({ ...u, destination: "session" }));
}

/** Child env: filtered process.env + instance env + the key. Exported for tests. */
export function buildChildEnv(instanceEnv: Record<string, string> | undefined, apiKey: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  // Ambient routing vars could silently move billing to another backend
  // (Bedrock/Vertex/Foundry/proxy). Only explicit instance config may set them.
  for (const k of AMBIENT_ROUTING_ENV) delete env[k];
  for (const [k, v] of Object.entries(instanceEnv ?? {})) env[k] = v;
  for (const k of STRIPPED_ENV) delete env[k];
  env.ANTHROPIC_API_KEY = apiKey;
  return env;
}

/**
 * Child env for claude_code_login. Removes API-key / bearer / routing vars so billing cannot silently become API or cloud.
 * CLAUDE_CONFIG_DIR: instance.claudeConfigDir, else the user's own env value, else unset. CLAUDE_CODE_OAUTH_TOKEN, if the
 * user exported it themselves, passes through untouched (Roots neither stores nor offers it). Exported for tests.
 */
export function buildLoginEnv(instance: Pick<AgentInstanceConfig, "env" | "claudeConfigDir">, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  for (const [k, v] of Object.entries(instance.env ?? {})) env[k] = v;
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", ...AMBIENT_ROUTING_ENV]) delete env[k];
  if (instance.claudeConfigDir) env.CLAUDE_CONFIG_DIR = instance.claudeConfigDir;
  return env;
}

/** Parse `claude auth status --json`. Only the login flag and method name are read; nothing else is kept. */
export function parseAuthStatus(stdout: string): { loggedIn: boolean; method?: string } | undefined {
  try {
    const d = JSON.parse(stdout);
    if (typeof d?.loggedIn !== "boolean") return undefined;
    return { loggedIn: d.loggedIn, method: typeof d.authMethod === "string" ? d.authMethod : undefined };
  } catch {
    return undefined;
  }
}

function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (typeof b === "string" ? b : b?.type === "text" ? b.text : "")).filter(Boolean).join("\n");
  return c == null ? "" : json(c);
}

type Item = { kind: "event"; body: AgentEventBody; meta?: Record<string, unknown> } | { kind: "end" };

export class ClaudeAdapter implements AgentAdapter {
  readonly instanceId: string;
  readonly driverId = "claude" as const;
  private pending = new Map<string, (optionId: string) => void>();
  private live = new Map<string, { q: ClaudeQuery; abort: AbortController }>();

  constructor(private o: ClaudeAdapterOptions) {
    this.instanceId = o.instance.id;
  }

  private candidates(): string[] {
    return this.o.instance.executable ? [this.o.instance.executable] : ["claude"];
  }

  async detect(): Promise<AgentAvailability> {
    return detectExecutable(this.candidates());
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    return { streaming: true, resume: true, modelSwitch: true, modelSwitchMidSession: true, permissions: true, cancel: true, mcp: true, images: false };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) {
      return { ready: false, methodId: gate.method?.id, mode: gate.method?.mode ?? "unknown", detail: "Blocked by compliance policy", blockedReason: gate.reason };
    }
    if (gate.method.id === LOGIN_METHOD) return this.loginAuthStatus();
    const key = await this.o.ctx.getSecret(KEY_NAME);
    if (!key) return { ready: false, methodId: gate.method.id, mode: "api_key", detail: NO_KEY_DETAIL };
    return { ready: true, methodId: gate.method.id, mode: "api_key", detail: `${KEY_NAME} available (Claude runs in --bare mode; login/keychain never read)` };
  }

  /** Ask the binary itself (`claude auth status --json`, same CLAUDE_CONFIG_DIR). Credential files are never read. */
  private async loginAuthStatus(): Promise<AuthStatus> {
    const base = { methodId: LOGIN_METHOD, mode: "subscription" as const };
    const exe = this.o.queryFn ? this.candidates()[0]! : findExecutable(this.candidates());
    if (!exe) return { ...base, ready: false, detail: "claude is not installed (not found on PATH)." };
    const env = buildLoginEnv(this.o.instance);
    let r;
    try {
      r = await (this.o.runFn ?? runCommand)([exe, "auth", "status", "--json"], { env, timeoutMs: 10000 });
    } catch {
      return { ...base, ready: true, detail: "login not verified" };
    }
    const st = parseAuthStatus(r.stdout);
    if (!st) return { ...base, ready: true, detail: "login not verified" };
    if (!st.loggedIn) return { ...base, ready: false, detail: "Not logged in. Run `claude auth login` (or `claude` then /login) with the same CLAUDE_CONFIG_DIR." };
    return { ...base, ready: true, detail: `Claude Code login found${st.method ? ` (${st.method})` : ""}; Roots only starts the official binary` };
  }

  /** Static aliases: spawning the CLI just to list models is not worth it. Not a universal availability claim. */
  async listModels(): Promise<ModelInfo[]> {
    const d = "Claude Code alias";
    return [
      { id: "default", displayName: "default", description: `${d} (CLI default)`, isDefault: true },
      { id: "sonnet", displayName: "sonnet", description: d },
      { id: "opus", displayName: "opus", description: d },
      { id: "haiku", displayName: "haiku", description: d },
    ];
  }

  async createSession(options: SessionOptions): Promise<AgentSession> {
    // Nothing native exists until the first turn's init message supplies the session id.
    return { rootsSessionId: options.rootsSessionId, instanceId: this.instanceId, nativeSessionId: "", cwd: options.cwd, modelId: options.modelId };
  }

  async resumeSession(nativeId: string, options: SessionOptions): Promise<AgentSession> {
    return { rootsSessionId: options.rootsSessionId, instanceId: this.instanceId, nativeSessionId: nativeId, cwd: options.cwd, modelId: options.modelId };
  }

  async setModel(session: AgentSession, modelId: string): Promise<void> {
    session.modelId = modelId;
    const live = this.live.get(session.rootsSessionId);
    if (live?.q.setModel) await live.q.setModel(modelId === "default" ? undefined : modelId).catch(() => {});
  }

  async respondToPermission(requestId: string, optionId: string): Promise<void> {
    const r = this.pending.get(requestId);
    if (!r) throw new Error(`no pending permission request ${requestId}`);
    this.pending.delete(requestId);
    r(optionId);
  }

  async cancel(session: AgentSession): Promise<void> {
    const live = this.live.get(session.rootsSessionId);
    if (!live) return;
    live.abort.abort();
  }

  async dispose(): Promise<void> {
    for (const l of this.live.values()) l.abort.abort();
    for (const r of this.pending.values()) r("deny");
    this.pending.clear();
  }

  private async getQueryFn(): Promise<ClaudeQueryFn> {
    if (this.o.queryFn) return this.o.queryFn;
    const mod = await import("@anthropic-ai/claude-agent-sdk");
    return mod.query as unknown as ClaudeQueryFn;
  }

  async *execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const turnId = request.turnId;
    const wrap = (body: AgentEventBody, meta?: Record<string, unknown>): AgentEvent => ({
      rootsSessionId: session.rootsSessionId,
      instanceId: this.instanceId,
      nativeSessionId: session.nativeSessionId || undefined,
      turnId,
      ts: Date.now(),
      meta: { driver: "claude", ...meta },
      ...body,
    });
    yield wrap({ type: "turn.started" });

    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) {
      yield wrap({ type: "execution.error", message: gate.reason, recoverable: false });
      return;
    }
    const loginMode = gate.method.id === LOGIN_METHOD;
    let apiKey: string | undefined;
    if (!loginMode) {
      apiKey = await this.o.ctx.getSecret(KEY_NAME);
      if (!apiKey) {
        yield wrap({ type: "execution.error", message: NO_KEY_DETAIL, recoverable: false });
        return;
      }
    }
    const exe = this.o.queryFn ? this.candidates()[0]! : findExecutable(this.candidates());
    if (!exe) {
      yield wrap({ type: "execution.error", message: "claude is not installed (not found on PATH).", recoverable: false });
      return;
    }

    const abort = new AbortController();
    const onAbort = () => abort.abort();
    if (signal.aborted) abort.abort();
    else signal.addEventListener("abort", onAbort, { once: true });

    const queue = new AsyncQueue<Item>();
    const push = (body: AgentEventBody, meta?: Record<string, unknown>) => queue.push({ kind: "event", body, meta });
    const myPending = new Set<string>();

    const canUseTool = (toolName: string, input: Record<string, unknown>, opts: { signal?: AbortSignal; suggestions?: any[]; toolUseID?: string }) =>
      new Promise<any>((resolve) => {
        if (abort.signal.aborted) return resolve({ behavior: "deny", message: "Aborted" });
        const requestId = randomUUID();
        myPending.add(requestId);
        const finish = (optionId: string, aborted = false) => {
          if (!myPending.delete(requestId)) return;
          this.pending.delete(requestId);
          const known = permissionOptions().find((x) => x.id === optionId);
          const decision: PermissionDecision = aborted || optionId === "__cancel__" ? "cancel" : (known?.decision ?? "deny");
          push({ type: "permission.resolved", requestId, decision, optionId: known?.id ?? "deny" });
          if (decision === "allow_once") resolve({ behavior: "allow", updatedInput: input });
          else if (decision === "allow_always") {
            const updates = sessionOnlyPermissionUpdates(opts.suggestions);
            resolve({ behavior: "allow", updatedInput: input, ...(updates.length ? { updatedPermissions: updates } : {}) });
          }
          else resolve({ behavior: "deny", message: aborted ? "Aborted" : "User denied in Roots" });
        };
        this.pending.set(requestId, (id) => finish(id));
        abort.signal.addEventListener("abort", () => finish("deny", true), { once: true });
        const summary = summarizeInput(input as any);
        push(
          {
            type: "permission.requested",
            requestId,
            toolCallId: opts.toolUseID,
            title: summary ? `${toolName}: ${summary}` : toolName,
            detail: json(input),
            options: permissionOptions(),
          },
          { toolName, toolUseID: opts.toolUseID },
        );
      });

    const options: Record<string, any> = {
      cwd: session.cwd,
      permissionMode: "default",
      canUseTool,
      includePartialMessages: true,
      abortController: abort,
      pathToClaudeCodeExecutable: exe,
      env: loginMode ? buildLoginEnv(this.o.instance) : buildChildEnv(this.o.instance.env, apiKey!),
      // API-key mode: never load project/user/local settings (permissions.allow, env, apiKeyHelper).
      // Login mode: only the user's own Claude settings.
      settingSources: loginMode ? ["user"] : [],
      additionalDirectories: [session.cwd],
      // --bare would skip OAuth/keychain, so login mode must not pass it.
      ...(loginMode ? {} : { extraArgs: { bare: null } }),
    };
    if (this.o.instance.trustProjectMcp) {
      const servers = loadTrustedMcpServers(join(session.cwd, ".mcp.json"));
      if (servers) options.mcpServers = servers;
    }
    if (session.modelId && session.modelId !== "default") options.model = session.modelId;
    if (session.nativeSessionId) options.resume = session.nativeSessionId;
    const resumed = !!session.nativeSessionId;
    // Bounded stderr tail, used ONLY to recognise a missing session; never logged, emitted or stored.
    let stderrTail = "";
    options.stderr = (d: string) => { stderrTail = (stderrTail + d).slice(-STDERR_TAIL_BYTES); };
    const sessionGoneBody = () => ({ type: "execution.error", message: SESSION_GONE_MESSAGE, recoverable: true, sessionGone: true }) as const;

    const prompt = request.handoffContext ? `${request.handoffContext}\n\n---\n\n${request.prompt}` : request.prompt;

    let q: ClaudeQuery;
    try {
      q = (await this.getQueryFn())({ prompt, options });
    } catch (e) {
      signal.removeEventListener("abort", onAbort);
      yield wrap({ type: "execution.error", message: errMsg(e), recoverable: false });
      return;
    }
    this.live.set(session.rootsSessionId, { q, abort });

    // Pump SDK messages into the shared queue (permission events share it).
    const tools = new Map<string, { name: string; input?: Record<string, any> }>();
    let refused: string | undefined;
    const pump = (async () => {
      try {
        for await (const m of q) {
          if (refused) break;
          const r = this.handleMessage(m, session, resumed, tools, push, loginMode);
          if (r?.refuse) {
            refused = r.refuse;
            abort.abort();
            try { q.close?.(); } catch {}
            break;
          }
          if (m?.type === "result") break;
        }
        queue.push({ kind: "end" });
      } catch (e) {
        if (!refused && !abort.signal.aborted) {
          if (resumed && (SESSION_GONE_RE.test(errMsg(e)) || SESSION_GONE_RE.test(stderrTail))) push(sessionGoneBody());
          else push({ type: "execution.error", message: errMsg(e), recoverable: false });
        }
        queue.push({ kind: "end" });
      }
    })();

    let terminal = false;
    try {
      while (true) {
        const item = await queue.next();
        if (item.kind === "end") break;
        if (terminal) continue;
        // Terminal events end the turn; nothing after them is forwarded.
        if (item.body.type === "turn.completed" || item.body.type === "execution.error") terminal = true;
        if (refused && item.body.type === "turn.completed") continue;
        yield wrap(item.body, item.meta);
        if (terminal) break;
      }
      if (!terminal) {
        if (refused) yield wrap({ type: "execution.error", message: refused, recoverable: false });
        else if (abort.signal.aborted) yield wrap({ type: "execution.cancelled" });
        else if (resumed && SESSION_GONE_RE.test(stderrTail)) yield wrap(sessionGoneBody());
        else yield wrap({ type: "execution.error", message: "Claude ended without a result.", recoverable: true });
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!terminal || refused) abort.abort();
      try { q.close?.(); } catch {}
      this.live.delete(session.rootsSessionId);
      for (const id of myPending) this.pending.delete(id);
      await pump.catch(() => {});
    }
  }

  /** Map one SDK message to events. Returns {refuse} if the auth source is not the API key. */
  private handleMessage(
    m: any,
    session: AgentSession,
    resumed: boolean,
    tools: Map<string, { name: string; input?: Record<string, any> }>,
    push: (b: AgentEventBody, meta?: Record<string, unknown>) => void,
    loginMode = false,
  ): { refuse: string } | void {
    switch (m?.type) {
      case "system": {
        if (m.subtype !== "init") return;
        if (loginMode) {
          if (!LOGIN_API_KEY_SOURCES.includes(m.apiKeySource)) {
            return { refuse: `Refusing to run: Claude login mode expects an account login, but Claude reported API-key auth source ${m.apiKeySource}. Billing would not be your plan. Remove the key (apiKeyHelper, /login managed key) from your Claude settings or use the anthropic_api_key method.` };
          }
        } else if (m.apiKeySource !== "ANTHROPIC_API_KEY") {
          return { refuse: `Refusing to run: Claude reported auth source ${m.apiKeySource}, not your API key.` };
        }
        if (typeof m.session_id === "string") session.nativeSessionId = m.session_id;
        if (m.model && !session.modelId) session.modelId = m.model;
        push({ type: "session.started", nativeSessionId: session.nativeSessionId, modelId: m.model, resumed }, { apiKeySource: m.apiKeySource });
        return;
      }
      case "stream_event": {
        if (m.parent_tool_use_id) return;
        const ev = m.event;
        if (ev?.type === "content_block_delta") {
          const d = ev.delta;
          const mid = m.uuid ?? "stream";
          if (d?.type === "text_delta" && d.text) push({ type: "message.delta", messageId: String(mid), text: d.text }, { index: ev.index });
          else if (d?.type === "thinking_delta" && d.thinking) push({ type: "reasoning.status", text: clip(d.thinking, 200) });
        }
        return;
      }
      case "assistant": {
        if (m.parent_tool_use_id) return;
        const msg = m.message;
        const blocks: any[] = Array.isArray(msg?.content) ? msg.content : [];
        const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("");
        if (text) push({ type: "message.completed", messageId: String(msg?.id ?? m.uuid ?? randomUUID()), text }, { uuid: m.uuid });
        for (const b of blocks) {
          if (b?.type !== "tool_use") continue;
          tools.set(b.id, { name: b.name, input: b.input });
          const summary = summarizeInput(b.input);
          push(
            { type: "tool.started", toolCallId: b.id, kind: toolKind(b.name), title: summary ? `${b.name}: ${summary}` : b.name, input: json(b.input) },
            { toolUseId: b.id, toolName: b.name },
          );
        }
        return;
      }
      case "user": {
        const blocks: any[] = Array.isArray(m.message?.content) ? m.message.content : [];
        for (const b of blocks) {
          if (b?.type !== "tool_result") continue;
          const t = tools.get(b.tool_use_id);
          const failed = !!b.is_error;
          push(
            {
              type: "tool.completed",
              toolCallId: b.tool_use_id,
              status: failed ? "failed" : "completed",
              output: clip(contentText(b.content)) || undefined,
              files: t && !failed ? inputFiles(t.name, t.input) : undefined,
            },
            { toolUseId: b.tool_use_id, toolName: t?.name },
          );
        }
        return;
      }
      case "result": {
        const u = m.usage ?? {};
        push({ type: "usage.updated", inputTokens: u.input_tokens, outputTokens: u.output_tokens, costUsd: m.total_cost_usd }, { subtype: m.subtype });
        if (m.subtype === "success" && !m.is_error) {
          const sr = m.stop_reason;
          push({ type: "turn.completed", stopReason: sr === "max_tokens" ? "max_tokens" : sr === "refusal" ? "refusal" : "end_turn" }, { subtype: m.subtype });
        } else {
          const detail = m.subtype === "success" ? m.result : Array.isArray(m.errors) && m.errors.length ? m.errors.join("; ") : m.subtype;
          if (resumed && SESSION_GONE_RE.test(String(detail))) push({ type: "execution.error", message: SESSION_GONE_MESSAGE, recoverable: true, sessionGone: true }, { subtype: m.subtype });
          else push({ type: "execution.error", message: clip(String(detail || m.subtype), 1000), recoverable: m.subtype !== "error_during_execution" }, { subtype: m.subtype });
        }
        return;
      }
    }
  }
}

/** The SDK's text when `resume` names a session the CLI no longer has. */
const SESSION_GONE_RE = /No conversation found with session ID:/;
const SESSION_GONE_MESSAGE = "This Claude session no longer exists. Send your message again to continue in a new session with this conversation's history.";
const STDERR_TAIL_BYTES = 4096;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
