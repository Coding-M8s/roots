import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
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
 *  5. permissionMode follows the per-turn access level (default "ask" -> "default" + canUseTool; unknown values fall back to
 *     "ask"). Only an explicit "full" passes bypassPermissions (+ the SDK's allowDangerouslySkipPermissions); the adapter itself
 *     never approves anything: every request that still reaches canUseTool goes to the user.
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
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { checkAuthAllowed } from "../../core/compliance.ts";
import type {
  AgentAdapter,
  AgentAvailability,
  AccessLevel,
  AgentCapabilities,
  AgentCommand,
  AgentEvent,
  AgentEventBody,
  AgentInstanceConfig,
  AgentRequest,
  AgentSession,
  Attachment,
  AuthStatus,
  DriverContext,
  ModelInfo,
  PermissionDecision,
  PermissionOption,
  QuestionAnswers,
  AgentQuestion,
  SessionOptions,
  SharedMcpServer,
  ToolKind,
  LimitWindow,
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
export type ClaudeQueryFn = (params: { prompt: string | AsyncIterable<any>; options?: Record<string, any> }) => ClaudeQuery;

export interface ClaudeAdapterOptions {
  instance: AgentInstanceConfig;
  ctx: DriverContext;
  /** Test seam; defaults to the real SDK query(). */
  queryFn?: ClaudeQueryFn;
  /** Test seam for `claude auth status`; defaults to runCommand. */
  runFn?: typeof runCommand;
}

export const NO_KEY_DETAIL =
  "ANTHROPIC_API_KEY not set. Run `roots setup claude`.";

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

/** Parse `claude auth status --json`. Only the login flag, method name, email, plan and config folder are read; nothing else is kept. */
export function parseAuthStatus(stdout: string): { loggedIn: boolean; method?: string; email?: string; plan?: string; folder?: string } | undefined {
  try {
    const d = JSON.parse(stdout);
    if (typeof d?.loggedIn !== "boolean") return undefined;
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return { loggedIn: d.loggedIn, method: str(d.authMethod), email: str(d.email), plan: str(d.subscriptionType), folder: str(d.configDirectory) };
  } catch {
    return undefined;
  }
}

function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (typeof b === "string" ? b : b?.type === "text" ? b.text : "")).filter(Boolean).join("\n");
  return c == null ? "" : json(c);
}

/** SDK permissionMode per access level. Unknown values fall back to "ask". */
export function permissionModeFor(access: AccessLevel | string | undefined): { permissionMode: string; allowDangerouslySkipPermissions?: boolean } {
  switch (access) {
    case "edits": return { permissionMode: "acceptEdits" };
    case "auto": return { permissionMode: "auto" };
    case "full": return { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
    default: return { permissionMode: "default" };
  }
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Message content for a user turn: supported images inline, every other attachment as an absolute path in the text. */
export function buildUserContent(text: string, attachments: Attachment[] | undefined): string | any[] {
  if (!attachments?.length) return text;
  const images: any[] = [];
  const paths: string[] = [];
  for (const a of attachments) {
    const mt = a.kind === "image" ? (a.mimeType && Object.values(IMAGE_TYPES).includes(a.mimeType) ? a.mimeType : IMAGE_TYPES[extname(a.path).toLowerCase()]) : undefined;
    if (mt) {
      try {
        if (statSync(a.path).size <= MAX_IMAGE_BYTES) {
          images.push({ type: "image", source: { type: "base64", media_type: mt, data: readFileSync(a.path).toString("base64") } });
          continue;
        }
      } catch {}
    }
    paths.push(a.path);
  }
  const full = paths.length ? `${text}\n\nAttached files:\n${paths.map((p) => `- ${p}`).join("\n")}` : text;
  return [...images, { type: "text", text: full }];
}

/** Open-ended async iterable the SDK reads user messages from. Stays open until close(): ending it early would end the session's input. */
class InputStream implements AsyncIterable<any> {
  private items: any[] = [];
  private waiter?: (r: IteratorResult<any>) => void;
  private done = false;
  push(m: any): boolean {
    if (this.done) return false;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w({ value: m, done: false });
    } else this.items.push(m);
    return true;
  }
  close(): void {
    this.done = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }
  [Symbol.asyncIterator](): AsyncIterator<any> {
    return {
      next: () => (this.items.length ? Promise.resolve({ value: this.items.shift(), done: false }) : this.done ? Promise.resolve({ value: undefined, done: true }) : new Promise((r) => (this.waiter = r))),
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

const LIMIT_LABELS: Record<string, string> = { five_hour: "5 hours", seven_day: "Weekly", seven_day_opus: "Weekly (Opus)", seven_day_sonnet: "Weekly (Sonnet)", seven_day_overage_included: "Weekly (incl. overage)", overage: "Overage" };
/**
 * SDK rate_limit_event -> limit windows. Utilization is a fraction of the limit and can pass 1. Undefined without
 * usable percent data. Claude Code 2.1.353 reports every window in `unifiedWindows` (not in the SDK types) and
 * leaves the documented top-level `utilization` out below the warning level.
 */
export function limitWindows(info: any): LimitWindow[] | undefined {
  const one = (type: string, w: any): LimitWindow[] => {
    const u = w?.utilization, r = w?.resetsAt;
    if (typeof u !== "number" || !Number.isFinite(u) || u < 0) return [];
    const model = /^seven_day_(opus|sonnet)$/.exec(type)?.[1];
    return [{ label: LIMIT_LABELS[type] ?? "Plan limit", usedPercent: Math.min(100, u * 100), ...(typeof r === "number" ? { resetsAt: r < 1e12 ? r * 1000 : r } : {}), ...(model ? { model } : {}) }];
  };
  const all = Object.entries(info?.unifiedWindows ?? {}).filter(([k]) => LIMIT_LABELS[k]).flatMap(([k, w]) => one(k, w));
  const out = all.length ? all : one(info?.rateLimitType, info);
  return out.length ? out : undefined;
}

/** AskUserQuestion input -> Roots questions (ids q0, q1, ...). */
export function questionsFromInput(input: Record<string, any>): AgentQuestion[] {
  const qs: any[] = Array.isArray(input?.questions) ? input.questions : [];
  return qs.map((q, i) => ({
    id: `q${i}`,
    text: String(q?.question ?? ""),
    header: typeof q?.header === "string" ? q.header : undefined,
    options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => ({ label: String(o?.label ?? ""), description: typeof o?.description === "string" ? o.description : undefined })),
    multiSelect: !!q?.multiSelect,
    allowText: true,
  }));
}
/** Answers in the shape sdk-tools.d.ts documents: `answers` keyed by question text, multi-select labels joined with ", ". */
export function answersInput(input: Record<string, any>, answers: QuestionAnswers): Record<string, any> {
  const qs: any[] = Array.isArray(input?.questions) ? input.questions : [];
  const out: Record<string, string> = {};
  qs.forEach((q, i) => {
    const a = answers[`q${i}`];
    if (a?.length) out[String(q?.question ?? "")] = a.join(", ");
  });
  return { ...input, answers: out };
}

/** Absolute paths an edit tool call touches. Only for tools that name exactly the files they change; otherwise undefined. */
export function editPaths(name: string, input: Record<string, any> | undefined, cwd: string): string[] | undefined {
  if (toolKind(name) !== "edit") return undefined;
  const f = input?.file_path ?? input?.notebook_path;
  return typeof f === "string" && f ? [isAbsolute(f) ? f : resolve(cwd, f)] : undefined;
}

/** Roots shared MCP servers -> SDK mcpServers. Stdio servers get Claude credentials blanked in their env, then their own env on top. */
export function sharedMcpConfig(list: SharedMcpServer[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const s of list) {
    out[s.name] = "command" in s
      ? { type: "stdio", command: s.command, args: s.args, env: { ...Object.fromEntries(MCP_SCRUB_ENV.map((k) => [k, ""])), ...s.env } }
      : { type: "http", url: s.url, headers: s.headers };
  }
  return out;
}

const DISMISSED = "The user dismissed the question in Roots without answering. Do not ask it again; continue or ask in your reply instead.";
const STEER_GRACE_MS = 5000;

interface TurnState {
  tools: Map<string, { name: string; input?: Record<string, any> }>;
  /** Steered messages the CLI has not yet shown it consumed. */
  steered: Set<string>;
  usageIn: number; usageOut: number; usageCached: number; cost?: number;
  ctxTokens?: number; ctxModel?: string;
  /** Message being streamed and how many of its text blocks are complete: one Roots message for each text block. */
  msgId?: string; msgTexts?: number;
  /** Called at a successful result: true when the turn can end now. */
  canFinish: () => boolean;
}

type Item = { kind: "event"; body: AgentEventBody; meta?: Record<string, unknown> } | { kind: "end" };

export class ClaudeAdapter implements AgentAdapter {
  readonly instanceId: string;
  readonly driverId = "claude" as const;
  private pending = new Map<string, (optionId: string) => void>();
  private live = new Map<string, { q: ClaudeQuery; abort: AbortController; steer: (text: string, attachments?: Attachment[]) => boolean }>();
  private questions = new Map<string, (answers: QuestionAnswers | null) => void>();
  private commands = new Map<string, AgentCommand[]>();
  /** Last total_cost_usd per native session: the SDK total is cumulative, a turn's cost is the difference. */
  private costTotals = new Map<string, number>();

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
    return { streaming: true, resume: true, modelSwitch: true, modelSwitchMidSession: true, permissions: true, cancel: true, mcp: true, images: true, accessLevels: ["ask", "edits", "auto", "full"], accessEnforcedBy: "agent", steer: true, compact: true, plan: true };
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
    if (!st) return { ...base, ready: true, detail: "login not verified", ...(this.o.instance.claudeConfigDir ? { account: { folder: this.o.instance.claudeConfigDir } } : {}) };
    if (!st.loggedIn) return { ...base, ready: false, detail: "Not logged in. Run `claude auth login` (or `claude` then /login) with the same CLAUDE_CONFIG_DIR." };
    const plan = st.plan ? `${st.plan[0]!.toUpperCase()}${st.plan.slice(1)} plan` : undefined;
    const label = [plan, st.email].filter(Boolean).join(" · ");
    const folder = this.o.instance.claudeConfigDir ?? st.folder;
    const account = label || folder ? { ...(label ? { label } : {}), ...(folder ? { folder } : {}) } : undefined;
    return { ...base, ready: true, detail: `Claude Code login found${st.method ? ` (${st.method})` : ""}; Roots only starts the official binary`, account };
  }

  /** Static aliases: spawning the CLI just to list models is not worth it. Not a universal availability claim. */
  private modelCache?: ModelInfo[];

  /**
   * Claude Code's own model list (the one its /model shows), read from the SDK. It starts the official
   * binary but sends no prompt, so it costs nothing. Falls back to the aliases when that fails.
   */
  async listModels(): Promise<ModelInfo[]> {
    if (this.modelCache) return this.modelCache;
    // One process at a time: a second caller waits for the first.
    this.modelRun ??= this.sdkModels().catch(() => undefined).finally(() => { this.modelRun = undefined; });
    const live = await this.modelRun;
    if (live?.length) return (this.modelCache = live);
    return this.aliasModels();
  }
  private modelRun?: Promise<ModelInfo[] | undefined>;

  private async sdkModels(): Promise<ModelInfo[] | undefined> {
    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) return undefined;
    const loginMode = gate.method.id === LOGIN_METHOD;
    const apiKey = loginMode ? undefined : await this.o.ctx.getSecret(KEY_NAME);
    if (!loginMode && !apiKey) return undefined;
    const exe = this.o.queryFn ? this.candidates()[0]! : findExecutable(this.candidates());
    if (!exe) return undefined;
    const query = await this.getQueryFn();
    const abort = new AbortController();
    const idle = (async function* () { await new Promise((r) => abort.signal.addEventListener("abort", r, { once: true })); })();
    const q: any = query({ prompt: idle as any, options: {
      cwd: tmpdir(), abortController: abort, pathToClaudeCodeExecutable: exe, permissionMode: "default",
      canUseTool: async () => ({ behavior: "deny", message: "Roots is only reading the model list." }),
      env: loginMode ? buildLoginEnv(this.o.instance) : buildChildEnv(this.o.instance.env, apiKey!),
      settingSources: loginMode ? ["user"] : [], ...(loginMode ? {} : { extraArgs: { bare: null } }),
    } } as any);
    try {
      if (typeof q?.supportedModels !== "function") return undefined;
      const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), 20000).unref?.());
      const list: any[] | undefined = await Promise.race([q.supportedModels(), timeout]);
      return list?.filter((m) => typeof m?.value === "string").map((m) => ({
        id: m.value,
        displayName: m.displayName || m.value,
        description: m.description || undefined,
        ...(m.value === "default" ? { isDefault: true } : {}),
        ...(typeof m.resolvedModel === "string" ? { resolvedModel: m.resolvedModel } : {}),
        ...(Array.isArray(m.supportedEffortLevels) ? { effortLevels: m.supportedEffortLevels.filter((level: unknown) => typeof level === "string") } : {}),
      }));
    } finally { abort.abort(); }
  }

  private aliasModels(): ModelInfo[] {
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
    return { rootsSessionId: options.rootsSessionId, instanceId: this.instanceId, nativeSessionId: "", cwd: options.cwd, modelId: options.modelId, mcpServers: options.mcpServers, native: { access: options.access } };
  }

  async resumeSession(nativeId: string, options: SessionOptions): Promise<AgentSession> {
    return { rootsSessionId: options.rootsSessionId, instanceId: this.instanceId, nativeSessionId: nativeId, cwd: options.cwd, modelId: options.modelId, mcpServers: options.mcpServers, native: { access: options.access } };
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

  async answerQuestion(requestId: string, answers: QuestionAnswers | null): Promise<void> {
    const r = this.questions.get(requestId);
    if (!r) throw new Error(`no pending question ${requestId}`);
    this.questions.delete(requestId);
    r(answers);
  }

  async steer(session: AgentSession, text: string, attachments?: Attachment[]): Promise<boolean> {
    return this.live.get(session.rootsSessionId)?.steer(text, attachments) ?? false;
  }

  /** Cached from the last init message for this cwd. Never starts a query. */
  async listCommands(cwd: string): Promise<AgentCommand[]> {
    return this.commands.get(cwd) ?? [];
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
    for (const r of this.questions.values()) r(null);
    this.questions.clear();
  }

  private async getQueryFn(): Promise<ClaudeQueryFn> {
    if (this.o.queryFn) return this.o.queryFn;
    const mod = await import("@anthropic-ai/claude-agent-sdk");
    return mod.query as unknown as ClaudeQueryFn;
  }

  async shortText(modelId: string, prompt: string, signal: AbortSignal): Promise<string | undefined> {
    const cwd = await mkdtemp(join(tmpdir(), "roots-short-text-"));
    const id = randomUUID();
    try {
      const session: AgentSession = { rootsSessionId: id, instanceId: this.instanceId, nativeSessionId: "", cwd, modelId };
      const parts: string[] = [];
      for await (const event of this.runQuery(session, { turnId: id, prompt }, signal, true)) {
        if (event.type === "message.completed") parts.push(event.text);
        if (event.type === "turn.completed") return parts.join("\n").trim() || undefined;
        if (event.type === "execution.error" || event.type === "execution.cancelled") return undefined;
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return this.runQuery(session, request, signal, false);
  }

  private async *runQuery(session: AgentSession, request: AgentRequest, signal: AbortSignal, short: boolean): AsyncIterable<AgentEvent> {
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
    const myQuestions = new Set<string>();
    const st: TurnState = { tools: new Map(), steered: new Set(), usageIn: 0, usageOut: 0, usageCached: 0, canFinish: () => st.steered.size === 0 };

    /** Ask the user an AskUserQuestion call; resolves null when dismissed. */
    const askQuestions = (input: Record<string, any>, toolUseID?: string): Promise<QuestionAnswers | null> =>
      new Promise((resolve) => {
        const questions = questionsFromInput(input);
        if (abort.signal.aborted || !questions.length) return resolve(null);
        const requestId = randomUUID();
        myQuestions.add(requestId);
        const finish = (answers: QuestionAnswers | null) => {
          if (!myQuestions.delete(requestId)) return;
          this.questions.delete(requestId);
          push({ type: "question.resolved", requestId, answered: !!answers });
          resolve(answers);
        };
        this.questions.set(requestId, finish);
        abort.signal.addEventListener("abort", () => finish(null), { once: true });
        push({ type: "question.requested", requestId, questions }, { toolUseID });
      });

    const canUseTool = (toolName: string, input: Record<string, unknown>, opts: { signal?: AbortSignal; suggestions?: any[]; toolUseID?: string }) => {
      if (toolName === "AskUserQuestion") {
        return askQuestions(input, opts.toolUseID).then((a) => (a ? { behavior: "allow", updatedInput: answersInput(input, a) } : { behavior: "deny", message: DISMISSED }));
      }
      return new Promise<any>((resolve) => {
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
            toolKind: toolKind(toolName),
            paths: editPaths(toolName, input as any, session.cwd),
          },
          { toolName, toolUseID: opts.toolUseID },
        );
      });
    };

    const access = request.access ?? (session.native as { access?: AccessLevel } | undefined)?.access;
    // A plan turn and a short text run are locked down: no settings, no MCP servers, no saved session.
    const plan = !short && request.plan === true;
    const locked = plan || short;
    const mode = locked ? { permissionMode: "plan" } : permissionModeFor(access);
    const options: Record<string, any> = {
      cwd: session.cwd,
      ...mode,
      canUseTool: locked ? async () => ({ behavior: "deny", message: plan ? "Planning permits only built-in file reads." : "Short text runs have no tools." }) : canUseTool,
      includePartialMessages: !short,
      ...(request.effort ? { effort: request.effort } : {}),
      abortController: abort,
      pathToClaudeCodeExecutable: exe,
      env: loginMode ? buildLoginEnv(this.o.instance) : buildChildEnv(this.o.instance.env, apiKey!),
      // API-key mode: never load project/user/local settings (permissions.allow, env, apiKeyHelper).
      // Login mode: only the user's own Claude settings.
      settingSources: loginMode && !locked ? ["user"] : [],
      additionalDirectories: [session.cwd],
      // --bare would skip OAuth/keychain, so login mode must not pass it.
      ...(loginMode ? {} : { extraArgs: { bare: null } }),
      ...(locked ? {
        extraArgs: { ...(loginMode ? {} : { bare: null }), restricted: null, "safe-mode": null },
        tools: plan ? ["Read", "Glob", "Grep"] : [],
        ...(short ? { maxTurns: 1 } : {}),
        strictMcpConfig: true,
        persistSession: false,
        verbatimPrompts: true,
      } : {}),
    };
    // bypassPermissions may skip canUseTool for questions; a PreToolUse hook is the supported way to still ask.
    if (mode.permissionMode === "bypassPermissions") {
      options.hooks = {
        PreToolUse: [{
          matcher: "AskUserQuestion",
          hooks: [async (inp: any, toolUseID?: string) => {
            const a = await askQuestions(inp?.tool_input ?? {}, toolUseID);
            return { hookSpecificOutput: a
              ? { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: answersInput(inp?.tool_input ?? {}, a) }
              : { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DISMISSED } };
          }],
        }],
      };
    }
    let servers: Record<string, any> | undefined;
    if (!locked && this.o.instance.trustProjectMcp) servers = loadTrustedMcpServers(join(session.cwd, ".mcp.json"));
    // Roots list wins on a name clash. Stdio servers never inherit Claude credentials through their env.
    if (!locked && session.mcpServers?.length) servers = { ...servers, ...sharedMcpConfig(session.mcpServers) };
    if (servers) options.mcpServers = servers;
    if (session.modelId && session.modelId !== "default") options.model = session.modelId;
    if (!plan && session.nativeSessionId) options.resume = session.nativeSessionId;
    const resumed = !plan && !!session.nativeSessionId;
    // Bounded stderr tail, used ONLY to recognise a missing session; never logged, emitted or stored.
    let stderrTail = "";
    options.stderr = (d: string) => { stderrTail = (stderrTail + d).slice(-STDERR_TAIL_BYTES); };
    const sessionGoneBody = () => ({ type: "execution.error", message: SESSION_GONE_MESSAGE, recoverable: true, sessionGone: true }) as const;

    // A raw command goes verbatim: no handoff context, no attachments.
    const text = request.handoffContext && !request.rawCommand ? `${request.handoffContext}\n\n---\n\n${request.prompt}` : request.prompt;
    const input = new InputStream();
    const userMsg = (content: string | any[], uuid: string) => ({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, uuid });
    input.push(userMsg(request.rawCommand ? text : buildUserContent(text, request.attachments), randomUUID()));
    let finishing = false;
    const steer = (t: string, atts?: Attachment[]): boolean => {
      if (finishing || abort.signal.aborted) return false;
      const uuid = randomUUID();
      if (!input.push(userMsg(buildUserContent(t, atts), uuid))) return false;
      st.steered.add(uuid);
      return true;
    };

    let q: ClaudeQuery;
    try {
      q = (await this.getQueryFn())({ prompt: input, options });
    } catch (e) {
      signal.removeEventListener("abort", onAbort);
      input.close();
      yield wrap({ type: "execution.error", message: errMsg(e), recoverable: false });
      return;
    }
    this.live.set(session.rootsSessionId, { q, abort, steer });

    // Pump SDK messages into the shared queue (permission events share it).
    let refused: string | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const pump = (async () => {
      try {
        for await (const m of q) {
          if (refused) break;
          if (grace) { clearTimeout(grace); grace = undefined; }
          const r = this.handleMessage(m, session, resumed, st, push, loginMode);
          if (r?.refuse) {
            refused = r.refuse;
            abort.abort();
            try { q.close?.(); } catch {}
            break;
          }
          if (m?.type === "result") {
            if (r?.more) {
              // A steered message is still unanswered: wait for its result, but never forever.
              grace = setTimeout(() => { finishing = true; push({ type: "turn.completed", stopReason: "end_turn" }); queue.push({ kind: "end" }); }, STEER_GRACE_MS);
              continue;
            }
            break;
          }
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
        if (item.body.type === "turn.completed" || item.body.type === "execution.error") { terminal = true; finishing = true; }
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
      finishing = true;
      if (grace) clearTimeout(grace);
      signal.removeEventListener("abort", onAbort);
      if (!terminal || refused) abort.abort();
      // Closing the input is safe now: the turn is over, so no canUseTool answer is outstanding.
      input.close();
      try { q.close?.(); } catch {}
      this.live.delete(session.rootsSessionId);
      for (const id of myPending) this.pending.delete(id);
      for (const id of myQuestions) { this.questions.get(id)?.(null); this.questions.delete(id); }
      await pump.catch(() => {});
    }
  }

  /** Map one SDK message to events. Returns {refuse} if the auth source is not the API key, {more} if a result arrived but a steered message is still unanswered. */
  private handleMessage(
    m: any,
    session: AgentSession,
    resumed: boolean,
    st: TurnState,
    push: (b: AgentEventBody, meta?: Record<string, unknown>) => void,
    loginMode = false,
  ): { refuse?: string; more?: boolean } | void {
    /** Name of the subagent that made a message, from its parent Agent/Task call. */
    const subagentOf = (parent: unknown): string | undefined => {
      if (typeof parent !== "string" || !parent) return undefined;
      const t = st.tools.get(parent);
      const i = t?.input;
      return clip(String(i?.description ?? i?.subagent_type ?? t?.name ?? "subagent"), 80);
    };
    const textId = (id: unknown): string => {
      const mid = String(id ?? "stream");
      if (mid !== st.msgId) { st.msgId = mid; st.msgTexts = 0; }
      return st.msgTexts ? `${mid}#${st.msgTexts}` : mid;
    };
    // A steered message that joins a running turn is often named only on the result, not on an assistant message.
    const answered = () => { for (const u of Array.isArray(m.user_message_uuids) ? m.user_message_uuids : m.user_message_uuid ? [m.user_message_uuid] : []) st.steered.delete(u); };
    switch (m?.type) {
      case "system": {
        if (m.subtype === "compact_boundary") { push({ type: "context.compacted" }); return; }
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
        const skills: string[] = Array.isArray(m.skills) ? m.skills.filter((x: unknown) => typeof x === "string") : [];
        const cmds: string[] = Array.isArray(m.slash_commands) ? m.slash_commands.filter((x: unknown) => typeof x === "string") : [];
        if (skills.length || cmds.length) {
          const skillSet = new Set(skills);
          this.commands.set(session.cwd, [
            ...cmds.filter((c) => !skillSet.has(c)).map((name) => ({ name, kind: "command" as const })),
            ...skills.map((name) => ({ name, kind: "skill" as const })),
          ]);
        }
        push({ type: "session.started", nativeSessionId: session.nativeSessionId, modelId: m.model, resumed }, { apiKeySource: m.apiKeySource });
        return;
      }
      case "rate_limit_event": {
        const windows = limitWindows(m.rate_limit_info);
        if (windows) push({ type: "limits.updated", windows });
        return;
      }
      case "stream_event": {
        if (m.parent_tool_use_id) return;
        const ev = m.event;
        if (ev?.type === "message_start") textId(ev.message?.id);
        if (ev?.type === "content_block_delta") {
          const d = ev.delta;
          const mid = textId(st.msgId); // not m.uuid: that is new for every delta
          if (d?.type === "text_delta" && d.text) push({ type: "message.delta", messageId: String(mid), text: d.text }, { index: ev.index });
          else if (d?.type === "thinking_delta" && d.thinking) push({ type: "reasoning.status", text: clip(d.thinking, 200) });
        }
        return;
      }
      case "assistant": {
        const sub = subagentOf(m.parent_tool_use_id);
        const msg = m.message;
        const blocks: any[] = Array.isArray(msg?.content) ? msg.content : [];
        if (!m.parent_tool_use_id) {
          answered();
          const u = msg?.usage;
          if (u && typeof u.input_tokens === "number") {
            st.ctxTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
            if (typeof msg?.model === "string") st.ctxModel = msg.model;
          }
          // Subagent text and deltas are never forwarded; only their tool calls (below).
          const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("");
          if (text) {
            push({ type: "message.completed", messageId: textId(msg?.id ?? m.uuid ?? randomUUID()), text }, { uuid: m.uuid });
            st.msgTexts = (st.msgTexts ?? 0) + 1; // the same message can bring more text after a tool call
          }
        }
        for (const b of blocks) {
          if (b?.type !== "tool_use") continue;
          st.tools.set(b.id, { name: b.name, input: b.input });
          const summary = summarizeInput(b.input);
          push(
            { type: "tool.started", toolCallId: b.id, kind: toolKind(b.name), title: summary ? `${b.name}: ${summary}` : b.name, input: json(b.input), ...(sub ? { subagent: sub } : {}) },
            { toolUseId: b.id, toolName: b.name },
          );
        }
        return;
      }
      case "user": {
        const blocks: any[] = Array.isArray(m.message?.content) ? m.message.content : [];
        for (const b of blocks) {
          if (b?.type !== "tool_result") continue;
          const t = st.tools.get(b.tool_use_id);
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
        answered();
        const u = m.usage ?? {};
        // Totals in the result are cumulative per session, so this turn's cost is the difference to the last total we saw.
        // A resumed session we have no baseline for gets no cost rather than a wrong one.
        const native = session.nativeSessionId;
        if (typeof m.total_cost_usd === "number") {
          const prev = this.costTotals.get(native);
          const delta = prev !== undefined ? (m.total_cost_usd >= prev ? m.total_cost_usd - prev : m.total_cost_usd) : resumed ? undefined : m.total_cost_usd;
          if (delta !== undefined) st.cost = Math.round(((st.cost ?? 0) + delta) * 1e8) / 1e8;
          if (native) this.costTotals.set(native, m.total_cost_usd);
        }
        if (typeof u.input_tokens === "number") st.usageIn += u.input_tokens;
        if (typeof u.output_tokens === "number") st.usageOut += u.output_tokens;
        if (typeof u.cache_read_input_tokens === "number") st.usageCached += u.cache_read_input_tokens;
        const mu = m.modelUsage && typeof m.modelUsage === "object" ? (m.modelUsage as Record<string, any>) : {};
        const win = (st.ctxModel && mu[st.ctxModel]?.contextWindow) ?? Object.values(mu).find((x: any) => typeof x?.contextWindow === "number")?.contextWindow;
        push(
          {
            type: "usage.updated",
            inputTokens: st.usageIn || u.input_tokens,
            outputTokens: st.usageOut || u.output_tokens,
            cachedInputTokens: st.usageCached || undefined,
            costUsd: st.cost,
            contextTokens: st.ctxTokens,
            contextWindow: typeof win === "number" ? win : undefined,
          },
          { subtype: m.subtype },
        );
        if (m.subtype === "success" && !m.is_error) {
          if (!st.canFinish()) return { more: true };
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
