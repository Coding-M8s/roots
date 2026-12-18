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
 *  - approvalPolicy "on-request" + sandbox "workspace-write"; approvals are never
 *    auto-accepted.
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAuthAllowed } from "../../core/compliance.ts";
import { SiwcAuth, clientIdMissingDetail } from "../../core/siwc.ts";
import type {
  AgentAdapter,
  AgentAvailability,
  AgentCapabilities,
  AgentEvent,
  AgentEventBody,
  AgentInstanceConfig,
  AgentRequest,
  AgentSession,
  AuthMethodSpec,
  AuthStatus,
  DriverContext,
  ExecutionMode,
  ModelInfo,
  PermissionDecision,
  PermissionOption,
  SessionOptions,
} from "../../core/types.ts";
import { spawnTransport, type AcpTransport } from "../acp/client.ts";
import { AsyncQueue, detectExecutable, findExecutable } from "../util.ts";
import { JsonRpcPeer, type JsonRpcId } from "./rpc.ts";

const LOCAL_KINDS = new Set(["local", "ollama", "lmstudio", "llamacpp", "llama.cpp"]);
const PROVIDER_ID = "roots";
const APPROVAL_POLICY = "on-request" as const;
const SANDBOX = "workspace-write" as const;
/** Approvals go to the Roots user, never to a reviewer set in the user's Codex config (e.g. auto_review). */
const APPROVALS_REVIEWER = "user" as const;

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

export function mapCodexNotification(method: string, params: any): CodexMapResult {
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
          body: { type: "tool.started", toolCallId: params.item.id, kind: t.kind, title: t.title, input: t.input },
          meta: { itemId: params.item.id, itemType: params.item.type },
        });
      }
      break;
    }
    case "item/completed": {
      const item = params.item;
      if (item?.type === "agentMessage") {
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
      const t = params.tokenUsage?.total;
      events.push({
        body: { type: "usage.updated", inputTokens: t?.inputTokens, outputTokens: t?.outputTokens },
        meta: { last: params.tokenUsage?.last, contextWindow: params.tokenUsage?.modelContextWindow },
      });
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
  queue: AsyncQueue<TurnItem>;
  done: boolean;
  pending: Map<string, { rpcId: JsonRpcId; legacy: boolean }>;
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
      images: false,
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
          ? { ready: true, methodId: method.id, mode, detail: "Signed in with ChatGPT (via Codex CLI login)" }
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
      // Default CODEX_HOME (the user's own Codex CLI sign-in). No API keys in env.
      env.OPENAI_API_KEY = undefined;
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
    const src = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
    const dst = join(home, "config.toml");
    await rm(dst, { force: true }); // also removes any older symlink to the user's real config
    try {
      const filtered = filterCodexConfig(await readFile(src, "utf8"));
      if (filtered) await writeFile(dst, filtered, { mode: 0o600 });
    } catch {}
  }

  private async readAccount(peer: JsonRpcPeer): Promise<{ type: string } | null> {
    const res = await peer.request("account/read", { refreshToken: false });
    return res?.account ?? null;
  }

  /** Returns an error message if the active account does not match the selected method. */
  private async verifyAccount(peer: JsonRpcPeer, method: AuthMethodSpec): Promise<string | null> {
    const exp = this.expectation(method);
    const acct = await this.readAccount(peer);
    const type = acct?.type;
    if (exp === "chatgpt") {
      return type === "chatgpt" ? null : "Not signed in with ChatGPT. Run `codex login` in your terminal.";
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
        out.push({ id: m.model ?? m.id, displayName: m.displayName ?? m.model, description: m.description || undefined, isDefault: !!m.isDefault });
      }
      cursor = res?.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  private threadParams(options: SessionOptions) {
    return {
      cwd: options.cwd,
      model: options.modelId ?? this.o.instance.provider?.model ?? undefined,
      approvalPolicy: APPROVAL_POLICY,
      approvalsReviewer: APPROVALS_REVIEWER,
      sandbox: SANDBOX,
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
    const t = threadId ? this.turns.get(threadId) : undefined;
    if (!t || t.done) return;
    const turnId: string | undefined = params?.turnId ?? params?.turn?.id;
    if (turnId) {
      if (!t.turnId) t.turnId = turnId;
      else if (t.turnId !== turnId) return; // another turn's traffic
    }
    const res = mapCodexNotification(method, params);
    for (const ev of res.events) t.queue.push({ kind: "event", ev });
    if (res.terminal) this.finishTurn(t, res.terminal);
  }

  private finishTurn(t: TurnState, terminal: NonNullable<CodexMapResult["terminal"]>): void {
    if (t.done) return;
    t.done = true;
    t.queue.push({ kind: "terminal", t: terminal });
  }

  private onServerRequest(peer: JsonRpcPeer, id: JsonRpcId, method: string, params: any): void {
    const kind =
      method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval"
        ? "v2"
        : method === "execCommandApproval" || method === "applyPatchApproval"
          ? "legacy"
          : null;
    if (!kind) {
      void peer.respondError(id, -32601, `Roots does not handle server request "${method}"`);
      return;
    }
    const threadId: string | undefined = params?.threadId ?? params?.conversationId;
    const t = threadId ? this.turns.get(threadId) : undefined;
    const deny = () => peer.respond(id, kind === "v2" ? { decision: "decline" } : { decision: legacyDecision("decline") });
    if (!t || t.done) {
      void deny();
      return;
    }
    const requestId = String(id);
    t.pending.set(requestId, { rpcId: id, legacy: kind === "legacy" });
    this.pendingOwner.set(requestId, t);
    let title: string;
    let detail: string | undefined;
    let toolCallId: string | undefined;
    if (method === "item/commandExecution/requestApproval") {
      title = params.command ? `Run command: ${params.command}` : "Run command";
      detail = [params.reason, params.cwd ? `cwd: ${params.cwd}` : null].filter(Boolean).join("\n") || undefined;
      toolCallId = params.itemId;
    } else if (method === "item/fileChange/requestApproval") {
      title = "Apply file changes";
      detail = params.reason ?? (params.grantRoot ? `Write access under ${params.grantRoot}` : undefined);
      toolCallId = params.itemId;
    } else if (method === "execCommandApproval") {
      title = `Run command: ${(params.command ?? []).join(" ")}`;
      detail = [params.reason, params.cwd ? `cwd: ${params.cwd}` : null].filter(Boolean).join("\n") || undefined;
      toolCallId = params.callId;
    } else {
      title = `Apply patch to ${Object.keys(params.fileChanges ?? {}).length} file(s)`;
      detail = params.reason ?? undefined;
      toolCallId = params.callId;
    }
    t.queue.push({
      kind: "event",
      ev: {
        body: { type: "permission.requested", requestId, toolCallId, title, detail, options: approvalOptions() },
        meta: { rpcId: id, method, itemId: toolCallId },
      },
    });
  }

  async respondToPermission(requestId: string, optionId: string): Promise<void> {
    const owner = this.pendingOwner.get(requestId);
    const p = owner?.pending.get(requestId);
    if (!owner || !p || !this.peer) throw new Error(`no pending permission request ${requestId}`);
    const known = approvalOptions().find((o) => o.id === optionId);
    const id = known ? known.id : "decline"; // unknown option never approves
    owner.pending.delete(requestId);
    this.pendingOwner.delete(requestId);
    await this.peer.respond(p.rpcId, { decision: p.legacy ? legacyDecision(id) : id });
    owner.queue.push({
      kind: "event",
      ev: { body: { type: "permission.resolved", requestId, decision: known?.decision ?? "deny", optionId: id } },
    });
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

    if (this.expectation(gate.method) === "siwc" && !this.liveThreads.has(session.nativeSessionId)) {
      try {
        await peer.request("thread/resume", { threadId: session.nativeSessionId, cwd: session.cwd, approvalPolicy: APPROVAL_POLICY, approvalsReviewer: APPROVALS_REVIEWER, sandbox: SANDBOX, excludeTurns: true });
        this.liveThreads.add(session.nativeSessionId);
      } catch (e) {
        yield wrap({ type: "execution.error", message: `Could not resume the thread after renewing the ChatGPT token: ${errMsg(e)}`, recoverable: true });
        return;
      }
    }

    const state: TurnState = { threadId: session.nativeSessionId, queue: new AsyncQueue(), done: false, pending: new Map() };
    this.turns.set(state.threadId, state);
    let aborted = false;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;

    const interrupt = async () => {
      aborted = true;
      // Decline outstanding approvals so the turn can unwind.
      for (const [rid, p] of [...state.pending]) {
        state.pending.delete(rid);
        this.pendingOwner.delete(rid);
        await peer.respond(p.rpcId, { decision: p.legacy ? legacyDecision("cancel") : "cancel" }).catch(() => {});
      }
      const tid = await turnIdReady.promise;
      if (tid) await peer.request("turn/interrupt", { threadId: state.threadId, turnId: tid }).catch(() => {});
      // Safety net if the server never confirms the interrupt.
      interruptTimer = setTimeout(() => this.finishTurn(state, { kind: "cancelled" }), 15000);
    };
    const turnIdReady = deferred<string | undefined>();
    const onAbort = () => void interrupt();
    if (signal.aborted) queueMicrotask(onAbort);
    else signal.addEventListener("abort", onAbort, { once: true });

    const text = request.handoffContext ? `${request.handoffContext}\n\n---\n\n${request.prompt}` : request.prompt;
    peer
      .request("turn/start", {
        threadId: state.threadId,
        input: [{ type: "text", text, text_elements: [] }],
        model: session.modelId ?? undefined,
        approvalsReviewer: APPROVALS_REVIEWER,
      })
      .then(
        (res: any) => {
          if (!state.turnId) state.turnId = res?.turn?.id;
          turnIdReady.resolve(state.turnId);
        },
        (err) => {
          turnIdReady.resolve(undefined);
          this.finishTurn(state, { kind: "error", message: errMsg(err), recoverable: true });
        },
      );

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
      this.turns.delete(state.threadId);
      for (const rid of state.pending.keys()) this.pendingOwner.delete(rid);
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
