/**
 * Codex adapter over the documented Codex App Server (`codex app-server`).
 *
 * Account safety:
 *  - Method gate: checkAuthAllowed() before anything is spawned.
 *  - API-key methods run with CODEX_HOME=<dataDir>/codex-home/<instance> (0700), a
 *    Roots-owned directory. The user's ~/.codex/auth.json is never read, copied or
 *    linked. The key is NOT persisted: Codex gets a `model_providers` entry with
 *    env_key="OPENAI_API_KEY" (verified live: no login call, no auth.json written), so the key
 *    exists only in the child's environment. Any auth.json found in the Roots-owned home (older
 *    Roots versions) is deleted at start and on dispose.
 *  - The user's config.toml is never linked. A FILTERED COPY (only mcp_servers tables and a few
 *    harmless keys; no model_provider/model_providers/profiles/auth) is written into the Roots home,
 *    and model_provider is pinned with -c, so Codex cannot write back to the real config and a
 *    hostile/odd config cannot re-route billing.
 *  - Before EVERY turn, account/read must match the selected method
 *    (apiKey vs chatgpt); otherwise the turn is refused. This prevents a silent
 *    switch between ChatGPT-plan billing and API billing.
 *  - chatgpt_login (opt-in only) never starts a login flow.
 *  - chatgpt_siwc: OpenAI's documented "Sign in with ChatGPT" for open-source/local apps
 *    (https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server). Roots owns the OAuth
 *    tokens (OS keychain, src/core/siwc.ts). The access token reaches Codex ONLY as ACCESS_TOKEN in the child
 *    environment (never argv), in the Roots-owned CODEX_HOME, behind a pinned `openai_chatgpt_plan` provider
 *    with requires_openai_auth=false. Not usable without a registered client ID; never falls back to another method.
 *    Docs: "Your app must refresh the OAuth token. With the env_key setup, restart app-server with the renewed
 *    ACCESS_TOKEN, then resume the saved thread." Preview limits (store:false/stream:true, no tool_search,
 *    no WebSockets) are handled by Codex itself under these overrides.
 *  - Access level (default "ask", unknown values fall back to "ask") picks sandbox + approvalPolicy + approvalsReviewer
 *    on thread/start, thread/resume and every turn/start. Approvals are never auto-accepted by this adapter.
 *  - MCP servers from Roots go through the JSON-RPC `config` param, never argv, so secret values stay off the process list.
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { checkAuthAllowed } from "../../core/compliance.ts";
import { SiwcAuth, clientIdMissingDetail, fileSiwcLock } from "../../core/siwc.ts";
import type {
  AgentAdapter,
  AccessLevel,
  AgentAvailability,
  AgentCapabilities,
  AgentCommand,
  AgentEvent,
  AgentEventBody,
  AgentInstanceConfig,
  AgentRequest,
  AgentQuestion,
  AgentSession,
  Attachment,
  AuthMethodSpec,
  AuthStatus,
  DriverContext,
  ExecutionMode,
  ModelInfo,
  PermissionDecision,
  LimitWindow,
  PermissionOption,
  QuestionAnswers,
  SessionOptions,
  SharedMcpServer,
} from "../../core/types.ts";
import { spawnTransport, type AcpTransport } from "../acp/client.ts";
import { AsyncQueue, detectExecutable, findExecutable } from "../util.ts";
import { elicitationQuestions } from "../elicitation.ts";
import { JsonRpcPeer, type JsonRpcId } from "./rpc.ts";

const LOCAL_KINDS = new Set(["local", "ollama", "lmstudio", "llamacpp", "llama.cpp"]);
const PROVIDER_ID = "roots";

export interface CodexAccess {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "on-request" | "never";
  /** Always set explicitly, so a reviewer in the user's own Codex config can never take over. */
  approvalsReviewer: "user" | "auto_review";
  sandboxPolicy: Record<string, unknown>;
}
/** Access level -> Codex settings. Anything unknown is "ask". */
export function codexAccess(level: AccessLevel | string | undefined): CodexAccess {
  const ws = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  switch (level) {
    case "edits": return { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: ws };
    case "auto": return { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: ws };
    case "full": return { sandbox: "danger-full-access", approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } };
    default: return { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } };
  }
}

const PLAN_ACCESS: CodexAccess = { ...codexAccess("ask"), approvalPolicy: "never" };
const PLAN_CONFIG = {
  "features.apps": false,
  "features.browser_use": false,
  "features.browser_use_external": false,
  "features.computer_use": false,
  "features.hooks": false,
  "features.plugins": false,
  "features.remote_plugin": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.skill_mcp_dependency_install": false,
  web_search: "disabled",
};

/**
 * The protocol lets Codex list a server with the state "disabled". A planning thread accepts only that
 * (not yet checked against a real Codex): any other or unknown state, or anything to call or read,
 * refuses the plan.
 */
function mcpServerOff(s: any): boolean {
  return s?.runtimeStatus === "disabled" && !Object.keys(s.tools ?? {}).length && !s.resources?.length && !s.resourceTemplates?.length;
}

const MCP_STATES = ["notStarted", "starting", "connected", "authenticationRequired", "failed", "cancelled", "disabled", null];

/** Which servers stopped a plan: cleaned names and known states only, never anything else Codex said. */
function mcpNames(list: any[]): string {
  const shown = list.slice(0, 3).map((s) => `${String(s?.name).replace(/[^\w.-]/g, "").slice(0, 32)}: ${MCP_STATES.includes(s?.runtimeStatus) ? s.runtimeStatus : "unknown"}`);
  return ` (${shown.join(", ")}${list.length > 3 ? `, and ${list.length - 3} more` : ""})`;
}

/** Roots shared MCP servers -> Codex `config.mcp_servers`. Values go over JSON-RPC, never argv. */
export function mcpConfig(list: SharedMcpServer[] | undefined): Record<string, unknown> | undefined {
  if (!list?.length) return undefined;
  const mcp_servers: Record<string, unknown> = {};
  for (const s of list) mcp_servers[s.name] = "command" in s ? { command: s.command, args: s.args, env: s.env } : { url: s.url, http_headers: s.headers };
  return { mcp_servers };
}

const LOCAL_IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** Turn input: images as localImage items, every other attachment as an absolute path in the text. */
export function buildInput(text: string, attachments: Attachment[] | undefined): any[] {
  const images = (attachments ?? []).filter((a) => a.kind === "image" && LOCAL_IMAGE_EXT.has(extname(a.path).toLowerCase()));
  const files = (attachments ?? []).filter((a) => !images.includes(a));
  const full = files.length ? `${text}\n\nAttached files:\n${files.map((f) => `- ${f.path}`).join("\n")}` : text;
  return [{ type: "text", text: full, text_elements: [] }, ...images.map((a) => ({ type: "localImage", path: a.path }))];
}

function windowLabel(mins: number | null | undefined): string {
  if (!mins) return "Plan limit";
  if (mins === 300) return "5 hours";
  if (mins === 10080) return "Weekly";
  if (mins % 1440 === 0) return `${mins / 1440} days`;
  if (mins % 60 === 0) return `${mins / 60} hours`;
  return `${mins} minutes`;
}
/** account/rateLimits/updated -> windows. Undefined when no window carries a percent. */
export function codexLimitWindows(snapshot: any): LimitWindow[] | undefined {
  const out: LimitWindow[] = [];
  // A snapshot for one model's own quota names that model; the account-wide one does not.
  const model = typeof snapshot?.normalModelSlug === "string" && snapshot.normalModelSlug && snapshot?.limitId !== "codex" ? snapshot.normalModelSlug : undefined;
  for (const w of [snapshot?.primary, snapshot?.secondary]) {
    if (!w || typeof w.usedPercent !== "number") continue;
    out.push({ label: windowLabel(w.windowDurationMins), usedPercent: w.usedPercent, ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt } : {}), ...(model ? { model } : {}) });
  }
  return out.length ? out : undefined;
}

/** What an item/permissions/requestApproval asks for, one line per grant, exactly as requested. */
export function describePermissions(p: any): string {
  const lines: string[] = [];
  if (p?.network) lines.push(`Network access: ${p.network.enabled === false ? "disabled" : "enabled"}`);
  const fs = p?.fileSystem;
  if (fs?.read?.length) lines.push(`Read: ${fs.read.join(", ")}`);
  if (fs?.write?.length) lines.push(`Write: ${fs.write.join(", ")}`);
  for (const e of fs?.entries ?? []) {
    const path = e.path?.type === "path" ? e.path.path : e.path?.type === "glob_pattern" ? e.path.pattern : e.path?.value?.kind ? `${e.path.value.kind}${e.path.value.subpath ? `/${e.path.value.subpath}` : ""}` : "?";
    lines.push(`${e.access === "write" ? "Write" : e.access === "deny" ? "Deny" : "Read"} (entry): ${path}`);
  }
  return lines.join("\n");
}
/** Only what was requested, nothing more. */
export function grantedFrom(p: any): Record<string, unknown> {
  return { ...(p?.network ? { network: p.network } : {}), ...(p?.fileSystem ? { fileSystem: p.fileSystem } : {}) };
}

export { elicitationQuestions };

export function isLocalProvider(instance: AgentInstanceConfig): boolean {
  return LOCAL_KINDS.has((instance.provider?.kind ?? "").toLowerCase());
}

/** `-c` overrides for codex_provider_key. wire_api "chat" is rejected by current Codex, so only "responses". */
/** `-c` overrides for openai_api_key: a custom provider that reads OPENAI_API_KEY from env (no login, no auth.json). */
export function openaiKeyConfigArgs(): string[] {
  return [
    `model_provider=${JSON.stringify(PROVIDER_ID)}`,
    `model_providers.${PROVIDER_ID}.name="OpenAI"`,
    `model_providers.${PROVIDER_ID}.base_url="https://api.openai.com/v1"`,
    `model_providers.${PROVIDER_ID}.wire_api="responses"`,
    `model_providers.${PROVIDER_ID}.env_key="OPENAI_API_KEY"`,
  ].flatMap((a) => ["-c", a]);
}

export const SIWC_PROVIDER_ID = "openai_chatgpt_plan";

/**
 * codex-app-server doc, step 2 ("Start app-server with a Responses provider"): `codex app-server --listen
 * stdio://` with these -c overrides. The token itself is NOT here: it is ACCESS_TOKEN in the child env.
 */
export function siwcConfigArgs(): string[] {
  const p = `model_providers.${SIWC_PROVIDER_ID}`;
  return [
    `model_provider="${SIWC_PROVIDER_ID}"`,
    `${p}.name="ChatGPT plan"`,
    `${p}.base_url="https://api.openai.com/v1"`,
    `${p}.env_key="ACCESS_TOKEN"`,
    `${p}.wire_api="responses"`,
    `${p}.requires_openai_auth=false`,
    `${p}.supports_websockets=false`,
  ].flatMap((a) => ["-c", a]);
}

const SAFE_TOP_LEVEL_KEYS = new Set(["file_opener", "hide_agent_reasoning", "show_raw_agent_reasoning", "disable_paste_burst", "check_for_update_on_startup"]);

/**
 * Filter a user's Codex config.toml down to MCP servers and harmless keys. Returns "" when
 * nothing can be kept safely (including when the result does not parse as TOML).
 */
export function filterCodexConfig(toml: string): string {
  const out: string[] = [];
  let keep = true; // top-level keys are filtered per key below
  let top = true;
  let inString: string | null = null;
  for (const line of toml.split("\n")) {
    // Track multi-line strings so a "[x]" inside one is not mistaken for a table header.
    const startsHeader = inString === null && /^\s*\[/.test(line);
    if (startsHeader && /^\s*\[\[?[^\[\]]+\]\]?\s*(#.*)?$/.test(line)) {
      top = false;
      const name = line.replace(/^\s*\[+\s*|\s*\]+\s*(#.*)?$/g, "").replace(/["']/g, "");
      keep = name === "mcp_servers" || name.startsWith("mcp_servers.");
    }
    if (inString === null && top && !startsHeader) {
      const m = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
      if (m && SAFE_TOP_LEVEL_KEYS.has(m[1]!) && !/("""|\'\'\')/.test(line)) out.push(line);
    } else if (keep && !top) {
      out.push(line);
    }
    for (const q of line.match(/"""|\'\'\'/g) ?? []) inString = inString === null ? q : inString === q ? null : inString;
  }
  const text = out.join("\n").trim();
  if (!text) return "";
  try {
    const parsed = Bun.TOML.parse(text) as Record<string, unknown>;
    for (const k of Object.keys(parsed)) if (k !== "mcp_servers" && !SAFE_TOP_LEVEL_KEYS.has(k)) return "";
  } catch {
    return "";
  }
  return text + "\n";
}

export function providerConfigArgs(instance: AgentInstanceConfig): string[] {
  const p = instance.provider;
  if (!p?.baseUrl) throw new Error("codex_provider_key requires instance.provider.baseUrl");
  const args = [
    `model_provider=${JSON.stringify(PROVIDER_ID)}`,
    `model_providers.${PROVIDER_ID}.name=${JSON.stringify(p.kind || "custom")}`,
    `model_providers.${PROVIDER_ID}.base_url=${JSON.stringify(p.baseUrl)}`,
    `model_providers.${PROVIDER_ID}.wire_api="responses"`,
  ];
  if (!isLocalProvider(instance)) args.push(`model_providers.${PROVIDER_ID}.env_key="ROOTS_CODEX_PROVIDER_KEY"`);
  return args.flatMap((a) => ["-c", a]);
}

// ---------------------------------------------------------------------------
// Notification -> event mapping (pure, exported for tests)
// ---------------------------------------------------------------------------

export interface CodexMapped {
  body: AgentEventBody;
  meta?: Record<string, unknown>;
}
export type CodexMapResult = { events: CodexMapped[]; terminal?: { kind: "completed" } | { kind: "cancelled" } | { kind: "error"; message: string; recoverable: boolean } };

function itemTool(item: any): { kind: "execute" | "edit" | "mcp" | "search" | "other"; title: string; input?: string } | null {
  switch (item?.type) {
    case "commandExecution":
      return { kind: "execute", title: item.command ?? "command", input: item.cwd ? `cwd: ${item.cwd}` : undefined };
    case "fileChange": {
      const n = (item.changes ?? []).length;
      return { kind: "edit", title: n === 1 ? `Edit ${item.changes[0].path}` : `Edit ${n} files` };
    }
    case "mcpToolCall":
      return { kind: "mcp", title: `${item.server}.${item.tool}`, input: safeJson(item.arguments) };
    case "webSearch":
      return { kind: "search", title: item.query ? `Web search: ${item.query}` : "Web search" };
    case "dynamicToolCall":
      return { kind: "other", title: item.tool ?? "tool", input: safeJson(item.arguments) };
    default:
      return null;
  }
}

function safeJson(v: unknown, max = 4000): string | undefined {
  if (v === undefined || v === null) return undefined;
  try {
    const s = JSON.stringify(v);
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return undefined;
  }
}

function itemOutput(item: any): string | undefined {
  switch (item?.type) {
    case "commandExecution":
      return item.aggregatedOutput ?? undefined;
    case "mcpToolCall":
      return item.error?.message ?? safeJson(item.result);
    case "dynamicToolCall":
      return safeJson(item.contentItems);
    default:
      return undefined;
  }
}

function itemFiles(item: any): string[] | undefined {
  if (item?.type !== "fileChange") return undefined;
  const files = (item.changes ?? []).map((c: any) => c.path).filter(Boolean);
  return files.length ? files : undefined;
}

export function mapCodexNotification(method: string, params: any, subagent?: string): CodexMapResult {
  const events: CodexMapped[] = [];
  switch (method) {
    case "item/agentMessage/delta":
      events.push({ body: { type: "message.delta", messageId: params.itemId, text: params.delta }, meta: { itemId: params.itemId } });
      break;
    case "item/commandExecution/outputDelta":
      events.push({ body: { type: "tool.updated", toolCallId: params.itemId, status: "running", output: params.delta }, meta: { itemId: params.itemId } });
      break;
    case "item/reasoning/summaryTextDelta":
      events.push({ body: { type: "reasoning.status", text: params.delta }, meta: { itemId: params.itemId, summaryIndex: params.summaryIndex } });
      break;
    case "item/started": {
      const t = itemTool(params.item);
      if (t) {
        events.push({
          body: { type: "tool.started", toolCallId: params.item.id, kind: t.kind, title: t.title, input: t.input, ...(subagent ? { subagent } : {}) },
          meta: { itemId: params.item.id, itemType: params.item.type },
        });
      }
      break;
    }
    case "item/completed": {
      const item = params.item;
      if (item?.type === "contextCompaction") {
        events.push({ body: { type: "context.compacted" }, meta: { itemId: item.id } });
      } else if (item?.type === "agentMessage") {
        events.push({ body: { type: "message.completed", messageId: item.id, text: item.text ?? "" }, meta: { itemId: item.id, phase: item.phase ?? undefined } });
      } else if (itemTool(item)) {
        const failed = item.status === "failed" || item.status === "declined";
        events.push({
          body: { type: "tool.completed", toolCallId: item.id, status: failed ? "failed" : "completed", output: itemOutput(item), files: itemFiles(item) },
          meta: { itemId: item.id, itemType: item.type, nativeStatus: item.status, exitCode: item.exitCode ?? undefined },
        });
      }
      break;
    }
    case "thread/tokenUsage/updated": {
      // total = the thread so far (tokens), last = the latest model call (what is in context now). costUsd stays unknown.
      const t = params.tokenUsage?.total;
      const l = params.tokenUsage?.last;
      events.push({
        body: {
          type: "usage.updated",
          inputTokens: t?.inputTokens,
          outputTokens: t?.outputTokens,
          cachedInputTokens: t?.cachedInputTokens,
          contextTokens: typeof l?.totalTokens === "number" ? l.totalTokens : undefined,
          contextWindow: typeof params.tokenUsage?.modelContextWindow === "number" ? params.tokenUsage.modelContextWindow : undefined,
        },
        meta: { last: l },
      });
      break;
    }
    case "account/rateLimits/updated": {
      const windows = codexLimitWindows(params?.rateLimits);
      if (windows) events.push({ body: { type: "limits.updated", windows } });
      break;
    }
    case "turn/plan/updated":
      if (Array.isArray(params.plan) && params.plan.length) {
        events.push({ body: { type: "reasoning.status", text: `Plan:\n${params.plan.map((p: any) => `[${p.status}] ${p.step}`).join("\n")}` } });
      }
      break;
    case "error": {
      const message = params.error?.message ?? "codex error";
      if (params.willRetry) {
        // Not terminal: Codex will retry. Surface as status only.
        events.push({ body: { type: "reasoning.status", text: `Retrying after error: ${message}` }, meta: { willRetry: true } });
      } else {
        return { events, terminal: { kind: "error", message, recoverable: false } };
      }
      break;
    }
    case "turn/completed": {
      const t = params.turn;
      if (t?.status === "interrupted") return { events, terminal: { kind: "cancelled" } };
      if (t?.status === "failed") return { events, terminal: { kind: "error", message: t.error?.message ?? "turn failed", recoverable: false } };
      return { events, terminal: { kind: "completed" } };
    }
    default:
      break;
  }
  return { events };
}

/** Approval wire decisions per request flavour. */
export function approvalOptions(): PermissionOption[] {
  const d = (id: string, label: string, decision: PermissionDecision): PermissionOption => ({ id, label, decision });
  return [
    d("accept", "Allow once", "allow_once"),
    d("acceptForSession", "Allow for this session", "allow_always"),
    d("decline", "Deny", "deny"),
    d("cancel", "Deny and stop turn", "cancel"),
  ];
}

function legacyDecision(optionId: string): unknown {
  switch (optionId) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "approved_for_session";
    case "cancel":
      return "abort";
    default:
      return { denied: { rejection: "Declined by user" } };
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface CodexAdapterOptions {
  instance: AgentInstanceConfig;
  ctx: DriverContext;
  version?: string;
  /** Test seam. */
  /** Test seam: SIWC token manager (default built from ctx keychain + prefs). */
  siwc?: SiwcAuth;
  transportFactory?(spec: { command: string; args: string[]; env: Record<string, string | undefined> }): AcpTransport;
}

interface TurnState {
  threadId: string;
  turnId?: string;
  plan?: boolean;
  queue: AsyncQueue<TurnItem>;
  done: boolean;
  cwd: string;
  pending: Map<string, { rpcId: JsonRpcId; legacy: boolean; perms?: unknown }>;
  /** Open questions: `reply(null)` dismisses (decline for forms), `cancel` is used when the turn ends under them. */
  questions: Map<string, { rpcId: JsonRpcId; reply: (a: QuestionAnswers | null) => unknown; cancel: unknown }>;
  /** Files each fileChange item lists, for permission.requested paths. */
  itemPaths: Map<string, string[]>;
  sawCompactionItem?: boolean;
  /** Thread totals when this turn began: the server reports totals, Roots counts per turn. */
  usageBase?: { input: number; output: number; cached: number };
  /** This turn is a /compact: it may end without a turn/completed we can see. */
  compacting?: boolean;
  compactTimer?: ReturnType<typeof setTimeout>;
}
type TurnItem = { kind: "event"; ev: CodexMapped } | { kind: "terminal"; t: NonNullable<CodexMapResult["terminal"]> };

type Expect = "apiKey" | "chatgpt" | "provider" | "siwc";

export class CodexAdapter implements AgentAdapter {
  readonly instanceId: string;
  readonly driverId = "codex" as const;

  private peer: JsonRpcPeer | null = null;
  private siwcAuth?: SiwcAuth;
  /** Access-token expiry (ms) of the token the running app-server was started with. */
  private serverTokenExp?: number;
  /** Threads known to the running app-server (cleared on restart; others need thread/resume). */
  private liveThreads = new Set<string>();
  private connecting: Promise<JsonRpcPeer> | null = null;
  private turns = new Map<string, TurnState>();
  private pendingOwner = new Map<string, TurnState>();
  private questionOwner = new Map<string, TurnState>();
  /** Subagent thread id -> the turn it works for and its label. Their traffic only shows as labelled tool calls. */
  private children = new Map<string, { owner: TurnState; label: string }>();
  private skills = new Map<string, AgentCommand[]>();

  constructor(private o: CodexAdapterOptions) {
    this.instanceId = o.instance.id;
  }

  private candidates(): string[] {
    return this.o.instance.executable ? [this.o.instance.executable] : ["codex"];
  }

  private expectation(method: AuthMethodSpec): Expect {
    if (method.id === "chatgpt_login") return "chatgpt";
    if (method.id === "chatgpt_siwc") return "siwc";
    if (method.id === "codex_provider_key") return "provider";
    return "apiKey";
  }

  private siwc(): SiwcAuth {
    const c = this.o.ctx;
    this.siwcAuth ??= this.o.siwc ?? new SiwcAuth({
      secrets: {
        get: (n) => c.getSecret(n),
        set: (n, v) => (c.setSecret ? c.setSecret(n, v) : Promise.reject(new Error("keychain write unavailable"))),
        delete: (n) => (c.deleteSecret ? c.deleteSecret(n) : Promise.resolve(false)),
      },
      prefs: c.prefs,
      lock: fileSiwcLock(),
    });
    return this.siwcAuth;
  }

  private home(): string {
    return join(this.o.ctx.dataDir, "codex-home", this.o.instance.id);
  }

  async detect(): Promise<AgentAvailability> {
    return detectExecutable(this.candidates());
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    return {
      streaming: true,
      resume: true,
      modelSwitch: true,
      modelSwitchMidSession: true,
      permissions: true,
      cancel: true,
      mcp: true,
      images: true,
      accessLevels: ["ask", "edits", "auto", "full"],
      accessEnforcedBy: "agent",
      steer: true,
      compact: true, plan: true,
      extensions: { appServer: true },
    };
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) {
      return { ready: false, methodId: gate.method?.id, mode: gate.method?.mode ?? "unknown", detail: "Blocked by compliance policy", blockedReason: gate.reason };
    }
    const { method } = gate;
    const exp = this.expectation(method);
    const mode: ExecutionMode = exp === "provider" && isLocalProvider(this.o.instance) ? "local" : method.mode;
    if (exp === "siwc") {
      // Gated: no registered client ID -> not ready. Never falls back to another method.
      const st = await this.siwc().state();
      return st.ready
        ? { ready: true, methodId: method.id, mode, detail: "Signed in with ChatGPT (Roots-owned SIWC session)" }
        : { ready: false, methodId: method.id, mode, detail: st.detail };
    }
    if (exp === "chatgpt") {
      try {
        const peer = await this.ensureServer();
        const acct = await this.readAccount(peer);
        return acct?.type === "chatgpt"
          ? { ready: true, methodId: method.id, mode, detail: "Signed in with ChatGPT (via Codex CLI login)", account: this.accountOf(acct) }
          : { ready: false, methodId: method.id, mode, detail: "Not signed in. Run `codex login` in your terminal." };
      } catch (e) {
        return { ready: false, methodId: method.id, mode, detail: `Codex check failed: ${errMsg(e)}` };
      }
    }
    if (exp === "provider" && isLocalProvider(this.o.instance)) {
      return { ready: !!this.o.instance.provider?.baseUrl, methodId: method.id, mode, detail: this.o.instance.provider?.baseUrl ? "Local provider (no key needed)" : "provider.baseUrl missing" };
    }
    const secret = method.secretName ? await this.o.ctx.getSecret(method.secretName) : undefined;
    return secret
      ? { ready: true, methodId: method.id, mode, detail: `${method.secretName} available` }
      : { ready: false, methodId: method.id, mode, detail: `${method.secretName} not set (add it to the keychain or environment)` };
  }

  // ---- server lifecycle ---------------------------------------------------

  async warmUp(): Promise<void> { await this.ensureServer(); }

  private async ensureServer(): Promise<JsonRpcPeer> {
    if (this.peer && !this.peer.isClosed) {
      const exp = this.serverTokenExp;
      // Docs: refresh, "restart app-server with the renewed ACCESS_TOKEN, then resume the saved thread."
      // Never restart under an active turn; the token has an hour of life and a skew margin.
      if (exp === undefined || exp - Date.now() > 2 * 60_000 || this.turns.size > 0) return this.peer;
      this.peer.dispose();
      this.peer = null;
    }
    if (this.connecting) return this.connecting;
    this.connecting = this.startServer().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async startServer(): Promise<JsonRpcPeer> {
    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) throw new Error(gate.reason);
    const { method } = gate;
    const exp = this.expectation(method);
    const local = exp === "provider" && isLocalProvider(this.o.instance);
    const exe = findExecutable(this.candidates());
    if (!exe) throw new Error("codex is not installed (not found on PATH).");

    let secret: string | undefined;
    if (exp === "siwc") {
      const st = await this.siwc().state();
      if (!st.ready) throw new Error(st.detail || clientIdMissingDetail());
      secret = await this.siwc().getAccessToken(); // refreshes first when near expiry
      this.serverTokenExp = await this.siwc().expiresAt();
    } else if (method.secretName && !local) {
      secret = await this.o.ctx.getSecret(method.secretName);
      if (!secret) throw new Error(`${method.secretName} is not set; cannot use ${method.label}.`);
    }

    const env: Record<string, string | undefined> = { ...(this.o.instance.env ?? {}), CODEX_API_KEY: undefined };
    const args = ["app-server"];
    if (exp === "chatgpt") {
      // The user's own Codex CLI sign-in: the codexHome setting, else their CODEX_HOME, else ~/.codex. No API keys in env.
      env.OPENAI_API_KEY = undefined;
      if (this.o.instance.codexHome) env.CODEX_HOME = this.o.instance.codexHome;
    } else {
      const home = this.home();
      await mkdir(home, { recursive: true, mode: 0o700 });
      await chmod(home, 0o700).catch(() => {});
      await rm(join(home, "auth.json"), { force: true }); // never leave a persisted credential
      await this.writeFilteredConfig(home);
      env.CODEX_HOME = home;
      if (exp === "siwc") {
        env.OPENAI_API_KEY = undefined; // never mix billing paths
        env.ACCESS_TOKEN = secret; // child env only, never argv
        args.push("--listen", "stdio://", ...siwcConfigArgs());
      } else if (exp === "apiKey") {
        env.OPENAI_API_KEY = secret; // env only; read by the env_key provider below
        args.push(...openaiKeyConfigArgs());
      } else {
        env.OPENAI_API_KEY = undefined; // never leak an OpenAI key to a third-party provider
        env.ROOTS_CODEX_PROVIDER_KEY = secret;
        args.push(...providerConfigArgs(this.o.instance));
      }
    }

    const spec = { command: exe, args, env };
    const transport = this.o.transportFactory ? this.o.transportFactory(spec) : spawnTransport(spec);
    const peer = new JsonRpcPeer(transport);
    peer.handlers = {
      onNotification: (m, p) => this.onNotification(m, p),
      onRequest: (id, m, p) => this.onServerRequest(peer, id, m, p),
      onExit: (msg) => {
        if (this.peer === peer) this.liveThreads.clear();
        for (const t of this.turns.values()) this.finishTurn(t, { kind: "error", message: msg, recoverable: false });
      },
    };
    try {
      await peer.request("initialize", { clientInfo: { name: "roots", title: "Roots", version: this.o.version ?? "0.1.0" }, capabilities: null });
      await peer.notify("initialized");
    } catch (e) {
      peer.dispose();
      throw new Error(`codex app-server startup failed: ${errMsg(e)}`);
    }
    this.peer = peer;
    this.liveThreads.clear();
    return peer;
  }

  /** Write a FILTERED COPY of the user's config.toml (mcp_servers + harmless keys) into the Roots home. */
  private async writeFilteredConfig(home: string): Promise<void> {
    const src = join(this.o.instance.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
    const dst = join(home, "config.toml");
    await rm(dst, { force: true }); // also removes any older symlink to the user's real config
    try {
      const filtered = filterCodexConfig(await readFile(src, "utf8"));
      if (filtered) await writeFile(dst, filtered, { mode: 0o600 });
    } catch {}
  }

  /** Plan and email from `account/read`, plus the codexHome setting. Screen only. */
  private accountOf(acct: { email?: string | null; planType?: string | null }): { label?: string; folder?: string } | undefined {
    const plan = acct.planType ? `${acct.planType[0]!.toUpperCase()}${acct.planType.slice(1)} plan` : undefined;
    const label = [plan, acct.email || undefined].filter(Boolean).join(" · ");
    const folder = this.o.instance.codexHome;
    return label || folder ? { ...(label ? { label } : {}), ...(folder ? { folder } : {}) } : undefined;
  }

  private async readAccount(peer: JsonRpcPeer): Promise<{ type: string; email?: string | null; planType?: string | null } | null> {
    const res = await peer.request("account/read", { refreshToken: false });
    return res?.account ?? null;
  }

  /** Returns an error message if the active account does not match the selected method. */
  private async verifyAccount(peer: JsonRpcPeer, method: AuthMethodSpec): Promise<string | null> {
    const exp = this.expectation(method);
    const acct = await this.readAccount(peer);
    const type = acct?.type;
    if (exp === "chatgpt") {
      return type === "chatgpt" ? null : `Not signed in with ChatGPT. Run \`${this.o.instance.codexHome ? `CODEX_HOME=${this.o.instance.codexHome} ` : ""}codex login\` in your terminal.`;
    }
    if (exp === "apiKey") {
      // The key lives in the env-key provider (no account object). Anything but "no account" /
      // an API-key account (e.g. a ChatGPT login) means the wrong billing path.
      return !type || type === "apiKey" ? null : `Codex account mismatch: expected API-key billing but found a ${type} account. Refusing to run to avoid billing the wrong account.`;
    }
    if (exp === "siwc") {
      // Isolated home + requires_openai_auth=false: Codex must hold no account of its own.
      return type ? `Codex reports a ${type} account in the isolated SIWC home. Refusing to run to avoid billing the wrong account.` : null;
    }
    // provider: never run against a ChatGPT account.
    return type === "chatgpt" ? "Codex is signed in with ChatGPT but this instance uses a custom provider. Refusing to run." : null;
  }

  // ---- models / sessions --------------------------------------------------

  async listModels(): Promise<ModelInfo[]> {
    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) return [];
    const peer = await this.ensureServer();
    const out: ModelInfo[] = [];
    let cursor: string | null = null;
    const exp = this.expectation(gate.method);
    do {
      const res: any = await peer.request("model/list", { cursor, includeHidden: false, ...(exp === "siwc" ? { modelProvider: SIWC_PROVIDER_ID } : exp !== "chatgpt" ? { modelProvider: PROVIDER_ID } : {}) });
      for (const m of res?.data ?? []) {
        if (m.hidden) continue;
        out.push({
          id: m.model ?? m.id, displayName: m.displayName ?? m.model, description: m.description || undefined, isDefault: !!m.isDefault,
          ...(Array.isArray(m.supportedReasoningEfforts) ? {
            effortLevels: m.supportedReasoningEfforts.map((entry: { reasoningEffort?: string }) => entry?.reasoningEffort).filter((level: unknown) => typeof level === "string"),
          } : {}),
          ...(typeof m.defaultReasoningEffort === "string" ? { defaultEffort: m.defaultReasoningEffort } : {}),
        });
      }
      cursor = res?.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  private threadParams(options: SessionOptions) {
    const a = codexAccess(options.access);
    const config = mcpConfig(options.mcpServers);
    return {
      cwd: options.cwd,
      model: options.modelId ?? this.o.instance.provider?.model ?? undefined,
      approvalPolicy: a.approvalPolicy,
      approvalsReviewer: a.approvalsReviewer,
      sandbox: a.sandbox,
      ...(config ? { config } : {}),
    };
  }

  async createSession(options: SessionOptions): Promise<AgentSession> {
    const peer = await this.ensureServer();
    const res = await peer.request("thread/start", { ...this.threadParams(options), serviceName: "roots" });
    this.liveThreads.add(res.thread.id);
    return this.session(options, res.thread.id, res.model);
  }

  async resumeSession(nativeId: string, options: SessionOptions): Promise<AgentSession> {
    const peer = await this.ensureServer();
    const res = await peer.request("thread/resume", { threadId: nativeId, ...this.threadParams(options), excludeTurns: true });
    this.liveThreads.add(res.thread?.id ?? nativeId);
    return this.session(options, res.thread?.id ?? nativeId, res.model);
  }

  private session(options: SessionOptions, threadId: string, model?: string): AgentSession {
    return {
      rootsSessionId: options.rootsSessionId,
      instanceId: this.instanceId,
      nativeSessionId: threadId,
      cwd: options.cwd,
      modelId: options.modelId ?? model,
      mcpServers: options.mcpServers,
      native: { access: options.access },
    };
  }

  isSessionLive(session: AgentSession): boolean {
    return !!this.peer && !this.peer.isClosed && this.liveThreads.has(session.nativeSessionId);
  }

  async setModel(session: AgentSession, modelId: string): Promise<void> {
    session.modelId = modelId; // applied on the next turn/start
  }

  // ---- notifications & server requests -----------------------------------

  private onNotification(method: string, params: any): void {
    const threadId: string | undefined = params?.threadId ?? params?.turn?.threadId;
    let t = threadId ? this.turns.get(threadId) : undefined;
    if (!t && threadId) {
      // A subagent's thread: only its tool calls are shown (labelled); its text, usage and turn lifecycle never reach the parent.
      const child = this.children.get(threadId);
      if (child && !child.owner.done && (method === "item/started" || method === "item/completed") && itemTool(params?.item)) {
        for (const ev of mapCodexNotification(method, params, child.label).events) child.owner.queue.push({ kind: "event", ev });
      }
      return;
    }
    // Plan limits belong to the account, not to a thread: any running turn can report them.
    if (!t && !threadId && method === "account/rateLimits/updated") t = [...this.turns.values()].find((x) => !x.done);
    if (!t || t.done) return;
    const turnId: string | undefined = params?.turnId ?? params?.turn?.id;
    if (turnId) {
      if (!t.turnId) t.turnId = turnId;
      else if (t.turnId !== turnId) return; // another turn's traffic
    }
    if (method === "item/started" || method === "item/completed") this.trackItem(t, params.item);
    if (method === "item/fileChange/patchUpdated" && params.itemId && Array.isArray(params.changes)) t.itemPaths.set(params.itemId, params.changes.map((c: any) => String(c.path)));
    if (method === "item/started" && params.item?.type === "contextCompaction") t.sawCompactionItem = true;
    // Deprecated twin of the contextCompaction item: only used when the item never showed up.
    if (method === "thread/compacted" && !t.sawCompactionItem) t.queue.push({ kind: "event", ev: { body: { type: "context.compacted" } } });
    if ((method === "thread/compacted" || (method === "item/completed" && params.item?.type === "contextCompaction")) && !t.compactTimer) {
      // A /compact turn should end with turn/completed; do not hang if the server never sends it.
      if (t.compacting) t.compactTimer = setTimeout(() => this.finishTurn(t!, { kind: "completed" }), 10000);
    }
    const res = mapCodexNotification(method, params);
    if (method === "thread/tokenUsage/updated") for (const ev of res.events) this.perTurnUsage(t, ev.body, params.tokenUsage?.last);
    for (const ev of res.events) t.queue.push({ kind: "event", ev });
    if (res.terminal) this.finishTurn(t, res.terminal);
  }

  /** Turn the thread totals in a usage event into this turn's tokens. */
  private perTurnUsage(t: TurnState, body: AgentEventBody, last: any): void {
    if (body.type !== "usage.updated") return;
    const { inputTokens: i = 0, outputTokens: o = 0, cachedInputTokens: c = 0 } = body;
    // The first report of a turn covers one model call (`last`), so the rest of the total is older turns.
    t.usageBase ??= last ? { input: i - (last.inputTokens ?? 0), output: o - (last.outputTokens ?? 0), cached: c - (last.cachedInputTokens ?? 0) } : { input: 0, output: 0, cached: 0 };
    if (body.inputTokens !== undefined) body.inputTokens = Math.max(0, i - t.usageBase.input);
    if (body.outputTokens !== undefined) body.outputTokens = Math.max(0, o - t.usageBase.output);
    if (body.cachedInputTokens !== undefined) body.cachedInputTokens = Math.max(0, c - t.usageBase.cached);
  }

  private trackItem(t: TurnState, item: any): void {
    if (!item) return;
    if (item.type === "fileChange" && item.id && Array.isArray(item.changes)) t.itemPaths.set(item.id, item.changes.map((c: any) => String(c.path)));
    if (item.type === "subAgentActivity" && item.agentThreadId) this.children.set(item.agentThreadId, { owner: t, label: String(item.agentPath || "subagent").slice(-80) });
    if (item.type === "collabAgentToolCall" && Array.isArray(item.receiverThreadIds)) {
      for (const id of item.receiverThreadIds) if (!this.children.has(id)) this.children.set(id, { owner: t, label: String(item.prompt ?? item.tool ?? "subagent").replace(/\s+/g, " ").slice(0, 60) });
    }
  }

  private finishTurn(t: TurnState, terminal: NonNullable<CodexMapResult["terminal"]>): void {
    if (t.done) return;
    t.done = true;
    clearTimeout(t.compactTimer);
    // Open questions die with the turn: answer the server so nothing stays parked.
    for (const [rid, q] of [...t.questions]) {
      t.questions.delete(rid);
      this.questionOwner.delete(rid);
      void this.peer?.respond(q.rpcId, q.cancel).catch(() => {});
      t.queue.push({ kind: "event", ev: { body: { type: "question.resolved", requestId: rid, answered: false } } });
    }
    for (const [id, c] of this.children) if (c.owner === t) this.children.delete(id);
    t.queue.push({ kind: "terminal", t: terminal });
  }

  private onServerRequest(peer: JsonRpcPeer, id: JsonRpcId, method: string, params: any): void {
    const kind =
      method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval"
        ? "v2"
        : method === "execCommandApproval" || method === "applyPatchApproval"
          ? "legacy"
          : null;
    const threadId: string | undefined = params?.threadId ?? params?.conversationId;
    let t = threadId ? this.turns.get(threadId) : undefined;
    let subagent: string | undefined;
    if (!t && threadId) {
      const child = this.children.get(threadId);
      if (child && !child.owner.done) { t = child.owner; subagent = child.label; }
    }
    if (t?.plan && method === "mcpServer/elicitation/request") {
      void peer.respond(id, { action: "decline", content: null, _meta: null }).catch(() => {});
      return;
    }
    if (t?.plan && method === "item/permissions/requestApproval") {
      void peer.respond(id, { permissions: {}, scope: "turn" }).catch(() => {});
      return;
    }
    if (method === "item/tool/requestUserInput") return this.onUserInput(peer, id, t, params);
    if (method === "mcpServer/elicitation/request") return this.onElicitation(peer, id, t, params);
    if (method === "item/permissions/requestApproval") return this.onPermissions(peer, id, t, params, subagent);
    if (!kind) {
      void peer.respondError(id, -32601, `Roots does not handle server request "${method}"`);
      return;
    }
    const deny = () => peer.respond(id, kind === "v2" ? { decision: "decline" } : { decision: legacyDecision("decline") });
    if (!t || t.done || t.plan) {
      void deny();
      return;
    }
    const requestId = String(id);
    t.pending.set(requestId, { rpcId: id, legacy: kind === "legacy" });
    this.pendingOwner.set(requestId, t);
    let title: string;
    let detail: string | undefined;
    let toolCallId: string | undefined;
    let toolKind: "edit" | "execute";
    let paths: string[] | undefined;
    if (method === "item/commandExecution/requestApproval") {
      title = params.command ? `Run command: ${params.command}` : "Run command";
      detail = [params.reason, params.cwd ? `cwd: ${params.cwd}` : null].filter(Boolean).join("\n") || undefined;
      toolCallId = params.itemId;
      toolKind = "execute";
    } else if (method === "item/fileChange/requestApproval") {
      title = "Apply file changes";
      detail = params.reason ?? (params.grantRoot ? `Write access under ${params.grantRoot}` : undefined);
      toolCallId = params.itemId;
      toolKind = "edit";
      // Only a plain patch lists every file it touches; a grantRoot or a reason for extra access means more than the list.
      const listed = t.itemPaths.get(params.itemId);
      if (!params.grantRoot && !params.reason && listed?.length) paths = listed.map((f) => (isAbsolute(f) ? f : resolvePath(t.cwd, f)));
    } else if (method === "execCommandApproval") {
      title = `Run command: ${(params.command ?? []).join(" ")}`;
      detail = [params.reason, params.cwd ? `cwd: ${params.cwd}` : null].filter(Boolean).join("\n") || undefined;
      toolCallId = params.callId;
      toolKind = "execute";
    } else {
      const files = Object.keys(params.fileChanges ?? {});
      title = `Apply patch to ${files.length} file(s)`;
      detail = params.reason ?? undefined;
      toolCallId = params.callId;
      toolKind = "edit";
      if (!params.grantRoot && !params.reason && files.length) paths = files.map((f) => (isAbsolute(f) ? f : resolvePath(t.cwd, f)));
    }
    t.queue.push({
      kind: "event",
      ev: {
        body: { type: "permission.requested", requestId, toolCallId, title, detail, options: approvalOptions(), toolKind, paths, ...(subagent ? { subagent } : {}) },
        meta: { rpcId: id, method, itemId: toolCallId },
      },
    });
  }

  private openQuestion(t: TurnState | undefined, id: JsonRpcId, peer: JsonRpcPeer, q: { title?: string; questions: AgentQuestion[]; reply: (a: QuestionAnswers | null) => unknown; cancel: unknown }): void {
    if (!t || t.done) {
      void peer.respond(id, q.cancel).catch(() => {});
      return;
    }
    const requestId = String(id);
    t.questions.set(requestId, { rpcId: id, reply: q.reply, cancel: q.cancel });
    this.questionOwner.set(requestId, t);
    t.queue.push({ kind: "event", ev: { body: { type: "question.requested", requestId, title: q.title, questions: q.questions }, meta: { rpcId: id } } });
  }

  /** item/tool/requestUserInput */
  private onUserInput(peer: JsonRpcPeer, id: JsonRpcId, t: TurnState | undefined, params: any): void {
    const qs: any[] = Array.isArray(params?.questions) ? params.questions : [];
    const questions: AgentQuestion[] = qs.map((q) => ({
      id: String(q.id),
      text: String(q.question ?? ""),
      header: typeof q.header === "string" ? q.header : undefined,
      options: (Array.isArray(q.options) ? q.options : []).map((o: any) => ({ label: String(o.label), description: o.description || undefined })),
      allowText: !!q.isOther || !Array.isArray(q.options) || q.options.length === 0,
      secret: !!q.isSecret,
    }));
    const empty = { answers: {} };
    this.openQuestion(t, id, peer, {
      questions,
      cancel: empty,
      reply: (a) => (a ? { answers: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, { answers: v }])) } : empty),
    });
  }

  /** mcpServer/elicitation/request: form -> typed questions, url -> show the URL, never open it. */
  private onElicitation(peer: JsonRpcPeer, id: JsonRpcId, t: TurnState | undefined, params: any): void {
    const cancel = { action: "cancel", content: null, _meta: null };
    const title = `${params?.serverName ?? "MCP server"}: ${params?.message ?? ""}`.trim();
    if (params?.mode === "form") {
      const set = elicitationQuestions(params.requestedSchema);
      if (!set.questions.length) return void peer.respond(id, { action: "decline", content: null, _meta: null }).catch(() => {});
      this.openQuestion(t, id, peer, { title, questions: set.questions, cancel, reply: (a) => (a ? { action: "accept", content: set.content(a), _meta: null } : { action: "decline", content: null, _meta: null }) });
    } else if (params?.mode === "url" && typeof params.url === "string") {
      this.openQuestion(t, id, peer, {
        title,
        questions: [{ id: "url", text: `${params.message ?? "Open this URL"}\n${params.url}`, options: [{ label: "I opened it" }, { label: "Decline" }], allowText: false }],
        cancel,
        reply: (a) => (a?.url?.[0] === "I opened it" ? { action: "accept", content: null, _meta: null } : { action: "decline", content: null, _meta: null }),
      });
    } else {
      void peer.respond(id, { action: "decline", content: null, _meta: null }).catch(() => {});
    }
  }

  /** item/permissions/requestApproval */
  private onPermissions(peer: JsonRpcPeer, id: JsonRpcId, t: TurnState | undefined, params: any, subagent?: string): void {
    if (!t || t.done) return void peer.respond(id, { permissions: {}, scope: "turn" }).catch(() => {});
    const requestId = String(id);
    t.pending.set(requestId, { rpcId: id, legacy: false, perms: grantedFrom(params?.permissions) });
    this.pendingOwner.set(requestId, t);
    const lines = describePermissions(params?.permissions);
    t.queue.push({
      kind: "event",
      ev: {
        body: {
          type: "permission.requested",
          requestId,
          toolCallId: params?.itemId,
          title: "Grant extra access",
          detail: [params?.reason, lines].filter(Boolean).join("\n") || undefined,
          options: [
            { id: "turn", label: "Allow once", decision: "allow_once" },
            { id: "session", label: "Allow for this session", decision: "allow_always" },
            { id: "decline", label: "Deny", decision: "deny" },
          ],
          toolKind: "other",
          ...(subagent ? { subagent } : {}),
        },
        meta: { rpcId: id, method: "item/permissions/requestApproval", itemId: params?.itemId },
      },
    });
  }

  async answerQuestion(requestId: string, answers: QuestionAnswers | null): Promise<void> {
    const owner = this.questionOwner.get(requestId);
    const q = owner?.questions.get(requestId);
    if (!owner || !q || !this.peer) throw new Error(`no pending question ${requestId}`);
    owner.questions.delete(requestId);
    this.questionOwner.delete(requestId);
    await this.peer.respond(q.rpcId, q.reply(answers));
    owner.queue.push({ kind: "event", ev: { body: { type: "question.resolved", requestId, answered: !!answers } } });
  }

  async respondToPermission(requestId: string, optionId: string): Promise<void> {
    const owner = this.pendingOwner.get(requestId);
    const p = owner?.pending.get(requestId);
    if (!owner || !p || !this.peer) throw new Error(`no pending permission request ${requestId}`);
    owner.pending.delete(requestId);
    this.pendingOwner.delete(requestId);
    if (p.perms !== undefined) {
      const known = ["turn", "session", "decline"].includes(optionId) ? optionId : "decline"; // unknown option never grants
      await this.peer.respond(p.rpcId, known === "decline" ? { permissions: {}, scope: "turn" } : { permissions: p.perms, scope: known });
      owner.queue.push({ kind: "event", ev: { body: { type: "permission.resolved", requestId, decision: known === "turn" ? "allow_once" : known === "session" ? "allow_always" : "deny", optionId: known } } });
      return;
    }
    const known = approvalOptions().find((o) => o.id === optionId);
    const id = known ? known.id : "decline"; // unknown option never approves
    await this.peer.respond(p.rpcId, { decision: p.legacy ? legacyDecision(id) : id });
    owner.queue.push({
      kind: "event",
      ev: { body: { type: "permission.resolved", requestId, decision: known?.decision ?? "deny", optionId: id } },
    });
  }

  async steer(session: AgentSession, text: string, attachments?: Attachment[]): Promise<boolean> {
    const t = this.turns.get(session.nativeSessionId);
    if (!t || t.done || !t.turnId || !this.peer) return false;
    try {
      await this.peer.request("turn/steer", { threadId: t.threadId, expectedTurnId: t.turnId, input: buildInput(text, attachments) });
      return true;
    } catch {
      return false;
    }
  }

  /** Skills from skills/list when the server already runs; never starts it. Cached per cwd. */
  async listCommands(cwd: string): Promise<AgentCommand[]> {
    if (this.peer && !this.peer.isClosed) {
      try {
        const res: any = await this.peer.request("skills/list", { cwds: [cwd] });
        const entry = (res?.data ?? []).find((e: any) => e.cwd === cwd) ?? res?.data?.[0];
        const cmds: AgentCommand[] = (entry?.skills ?? []).filter((x: any) => x.enabled !== false).map((x: any) => ({ name: String(x.name), description: x.shortDescription || x.description || undefined, kind: "skill" as const }));
        this.skills.set(cwd, cmds);
      } catch {}
    }
    return this.skills.get(cwd) ?? [];
  }

  // ---- execute ------------------------------------------------------------

  async *execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const turnId = request.turnId;
    const wrap = (body: AgentEventBody, meta?: Record<string, unknown>): AgentEvent => ({
      rootsSessionId: session.rootsSessionId,
      instanceId: this.instanceId,
      nativeSessionId: session.nativeSessionId,
      turnId,
      ts: Date.now(),
      meta: { driver: "codex", ...meta },
      ...body,
    });
    yield wrap({ type: "turn.started" });

    const gate = checkAuthAllowed(this.o.instance);
    if (!gate.allowed) {
      yield wrap({ type: "execution.error", message: gate.reason, recoverable: false });
      return;
    }

    let peer: JsonRpcPeer;
    try {
      peer = await this.ensureServer();
      const mismatch = await this.verifyAccount(peer, gate.method);
      if (mismatch) {
        yield wrap({ type: "execution.error", message: mismatch, recoverable: false });
        return;
      }
    } catch (e) {
      yield wrap({ type: "execution.error", message: errMsg(e), recoverable: false });
      return;
    }

    const access = request.access ?? (session.native as { access?: AccessLevel } | undefined)?.access;
    const plan = request.plan === true;
    let threadId = session.nativeSessionId;
    if (plan) {
      // Codex errors can quote server settings, so only these fixed words are ever shown.
      let step = "open a read-only thread";
      let found = "";
      try {
        const effective = await peer.request("config/read", { cwd: session.cwd, includeLayers: false });
        const configuredServers = Object.keys(effective.config?.mcp_servers ?? {});
        const disabledServers = Object.fromEntries(configuredServers.map((name) => [name, { enabled: false }]));
        const res = await peer.request("thread/start", {
          ...this.threadParams({ rootsSessionId: session.rootsSessionId, cwd: session.cwd, modelId: session.modelId }),
          sandbox: PLAN_ACCESS.sandbox,
          approvalPolicy: PLAN_ACCESS.approvalPolicy,
          config: { ...PLAN_CONFIG, mcp_servers: disabledServers },
          ephemeral: true,
          developerInstructions: "Return a plan based on read-only inspection. Do not change state or execute the plan.",
          serviceName: "roots",
        });
        threadId = res.thread.id;
        step = "confirm a read-only thread";
        if (res.sandbox?.type !== "readOnly" || res.sandbox.networkAccess !== false || res.approvalPolicy !== "never") {
          throw new Error(step);
        }
        step = "confirm that its MCP servers are off";
        let cursor: string | undefined;
        for (let page = 0; page === 0 || cursor; page++) {
          const mcp: any = await peer.request("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly", ...(cursor ? { cursor } : {}) });
          if (page >= 20 || !Array.isArray(mcp?.data)) throw new Error(step);
          const on = mcp.data.filter((s: unknown) => !mcpServerOff(s));
          if (on.length) {
            found = mcpNames(on);
            throw new Error(step);
          }
          cursor = mcp.nextCursor ?? undefined;
        }
      } catch {
        if (threadId && threadId !== session.nativeSessionId) void peer.request("thread/unsubscribe", { threadId }).catch(() => {});
        yield wrap({ type: "execution.error", message: `Plan not started: Codex did not ${step}${found}. Use Claude for the plan: type /agent claude, then /plan again.`, recoverable: false });
        return;
      }
    }
    if (!plan && this.expectation(gate.method) === "siwc" && !this.liveThreads.has(session.nativeSessionId)) {
      try {
        const ra = codexAccess(access);
        const config = mcpConfig(session.mcpServers);
        await peer.request("thread/resume", { threadId: session.nativeSessionId, cwd: session.cwd, approvalPolicy: ra.approvalPolicy, approvalsReviewer: ra.approvalsReviewer, sandbox: ra.sandbox, ...(config ? { config } : {}), excludeTurns: true });
        this.liveThreads.add(session.nativeSessionId);
      } catch (e) {
        yield wrap({ type: "execution.error", message: `Could not resume the thread after renewing the ChatGPT token: ${errMsg(e)}`, recoverable: true });
        return;
      }
    }

    if (plan && signal.aborted) {
      void peer.request("thread/unsubscribe", { threadId }).catch(() => {});
      yield wrap({ type: "execution.cancelled" });
      return;
    }

    const state: TurnState = { threadId, plan, queue: new AsyncQueue(), done: false, cwd: session.cwd, pending: new Map(), questions: new Map(), itemPaths: new Map() };
    this.turns.set(state.threadId, state);
    let aborted = false;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;

    const interrupt = async () => {
      aborted = true;
      // Decline outstanding approvals so the turn can unwind.
      for (const [rid, p] of [...state.pending]) {
        state.pending.delete(rid);
        this.pendingOwner.delete(rid);
        await peer.respond(p.rpcId, p.perms !== undefined ? { permissions: {}, scope: "turn" } : { decision: p.legacy ? legacyDecision("cancel") : "cancel" }).catch(() => {});
      }
      // Pending questions are cancelled too, so the server is not left waiting on the user.
      for (const [rid, q] of [...state.questions]) {
        state.questions.delete(rid);
        this.questionOwner.delete(rid);
        await peer.respond(q.rpcId, q.cancel).catch(() => {});
        state.queue.push({ kind: "event", ev: { body: { type: "question.resolved", requestId: rid, answered: false } } });
      }
      const tid = (await turnIdReady.promise) ?? state.turnId;
      if (tid) await peer.request("turn/interrupt", { threadId: state.threadId, turnId: tid }).catch(() => {});
      // Safety net if the server never confirms the interrupt.
      interruptTimer = setTimeout(() => this.finishTurn(state, { kind: "cancelled" }), 15000);
    };
    const turnIdReady = deferred<string | undefined>();
    const onAbort = () => void interrupt();
    if (signal.aborted) queueMicrotask(onAbort);
    else signal.addEventListener("abort", onAbort, { once: true });

    // A raw command goes verbatim. "/compact" is not a model prompt: it has its own request.
    const raw = !plan && request.rawCommand === true;
    const text = request.handoffContext && !raw ? `${request.handoffContext}\n\n---\n\n${request.prompt}` : request.prompt;
    const acc = plan ? PLAN_ACCESS : codexAccess(access);
    const started = (res: any) => {
      if (!state.turnId) state.turnId = res?.turn?.id;
      turnIdReady.resolve(state.turnId);
    };
    const failed = (err: unknown) => {
      turnIdReady.resolve(undefined);
      this.finishTurn(state, { kind: "error", message: errMsg(err), recoverable: true });
    };
    if (raw && request.prompt.trim() === "/compact") {
      state.compacting = true;
      peer.request("thread/compact/start", { threadId: state.threadId }).then((res: any) => started(res), failed);
    } else {
      peer
        .request("turn/start", {
          threadId: state.threadId,
          input: raw ? [{ type: "text", text, text_elements: [] }] : buildInput(text, request.attachments),
          model: session.modelId ?? undefined,
          effort: request.effort,
          // Every turn carries the access level, so a change applies to the next turn.
          approvalPolicy: acc.approvalPolicy,
          approvalsReviewer: acc.approvalsReviewer,
          sandboxPolicy: acc.sandboxPolicy,
        })
        .then((res: any) => started(res), failed);
    }

    try {
      while (true) {
        const item = await state.queue.next();
        if (item.kind === "event") {
          yield wrap(item.ev.body, item.ev.meta);
          continue;
        }
        const t = item.t;
        if (t.kind === "completed") yield wrap({ type: "turn.completed", stopReason: "end_turn" });
        else if (t.kind === "cancelled" || (aborted && t.kind === "error")) yield wrap({ type: "execution.cancelled" });
        else yield wrap({ type: "execution.error", message: t.message, recoverable: t.recoverable });
        return;
      }
    } finally {
      clearTimeout(interruptTimer);
      signal.removeEventListener("abort", onAbort);
      clearTimeout(state.compactTimer);
      this.turns.delete(state.threadId);
      if (plan) void peer.request("thread/unsubscribe", { threadId }).catch(() => {});
      for (const rid of state.pending.keys()) this.pendingOwner.delete(rid);
      for (const rid of state.questions.keys()) this.questionOwner.delete(rid);
      for (const [id, c] of this.children) if (c.owner === state) this.children.delete(id);
    }
  }

  async cancel(session: AgentSession): Promise<void> {
    const t = this.turns.get(session.nativeSessionId);
    if (!t?.turnId || !this.peer) return;
    await this.peer.request("turn/interrupt", { threadId: t.threadId, turnId: t.turnId }).catch(() => {});
  }

  async dispose(): Promise<void> {
    this.peer?.dispose();
    this.peer = null;
    this.liveThreads.clear();
    // Roots-owned home only (the chatgpt mode uses the user's own home: never touched).
    if (this.expectationOfInstance() !== "chatgpt") await rm(join(this.home(), "auth.json"), { force: true }).catch(() => {});
  }

  private expectationOfInstance(): Expect {
    const g = checkAuthAllowed(this.o.instance);
    return g.allowed ? this.expectation(g.method) : "apiKey";
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
