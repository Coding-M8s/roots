/**
 * Roots core contracts.
 *
 * The UI and controller depend ONLY on these types. Adapters translate native
 * agent protocols (Claude Agent SDK, Codex App Server, ACP) into these shapes.
 */

// ---------------------------------------------------------------------------
// Drivers, instances, auth, billing
// ---------------------------------------------------------------------------

export type DriverId = "claude" | "codex" | "cursor" | "grok" | "opencode" | "antigravity" | "acp" | "mock";

/** How a turn is paid for. Never inferred from "is logged in". */
export type ExecutionMode = "subscription" | "api_key" | "local" | "other" | "unknown";

/**
 * Compliance status of an auth method, from docs/provider-compliance.md.
 * - permitted: provider documents third-party use of this method.
 * - unclear: not documented either way. Disabled by default; explicit opt-in only.
 * - restricted: provider terms forbid it. Hard-disabled, no opt-in.
 */
export type ComplianceStatus = "permitted" | "unclear" | "restricted";

export interface AuthMethodSpec {
  id: string; // e.g. "anthropic_api_key", "chatgpt_login", "cursor_login"
  label: string;
  mode: ExecutionMode;
  compliance: ComplianceStatus;
  /** Short evidence pointer (doc URL / section) shown in /auth. */
  evidence: string;
  /** Env var or keychain secret name this method needs, if any. */
  secretName?: string;
  notes?: string;
}

export interface AgentInstanceConfig {
  id: string; // e.g. "claude", "codex-work"
  driverId: DriverId;
  displayName: string;
  executable?: string; // override path
  args?: string[];
  env?: Record<string, string>; // NON-secret env only
  /** Selected auth method id. Must exist in driver.authMethods. */
  authMethodId?: string;
  /** Auth methods with compliance "unclear" the user explicitly opted into. */
  optedInAuthMethods?: string[];
  /** BYOK provider settings (non-secret), e.g. base URL, provider name. */
  provider?: { kind: string; baseUrl?: string; model?: string };
  /**
   * Claude only: load the project's `.mcp.json`. Off by default because a repo can
   * ship MCP servers that run arbitrary commands with access to the child env.
   */
  trustProjectMcp?: boolean;
  /**
   * Claude only, claude_code_login method: CLAUDE_CONFIG_DIR for the child `claude` (a directory path,
   * not a credential). Unset: inherit the user's own CLAUDE_CONFIG_DIR, else claude's default.
   */
  claudeConfigDir?: string;
  enabled?: boolean;
}

export interface AgentAvailability {
  installed: boolean;
  executablePath?: string;
  version?: string;
  error?: string;
}

export interface AuthStatus {
  /** Ready to run a turn with the selected auth method. */
  ready: boolean;
  methodId?: string;
  mode: ExecutionMode;
  /** Human detail, e.g. "API key from keychain", "Signed in (cursor_login)". */
  detail: string;
  /** Set when the selected method is blocked by compliance policy. */
  blockedReason?: string;
}

export interface AgentCapabilities {
  streaming: boolean;
  resume: boolean;
  modelSwitch: boolean;
  modelSwitchMidSession: boolean;
  permissions: boolean;
  cancel: boolean;
  mcp: boolean;
  images: boolean;
  /** Provider-specific extension flags. */
  extensions?: Record<string, unknown>;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
}

// ---------------------------------------------------------------------------
// Sessions and requests
// ---------------------------------------------------------------------------

export interface SessionOptions {
  rootsSessionId: string;
  cwd: string;
  modelId?: string;
}

/** Live handle to a native agent session. Adapter-owned `native` payload. */
export interface AgentSession {
  rootsSessionId: string;
  instanceId: string;
  nativeSessionId: string;
  cwd: string;
  modelId?: string;
  native?: unknown;
}

export interface AgentRequest {
  turnId: string;
  /** Text the user typed. */
  prompt: string;
  /**
   * Portable handoff context to prepend (already rendered by HandoffService).
   * Adapter delivers it through the agent's supported prompting interface.
   */
  handoffContext?: string;
}

export type PermissionDecision = "allow_once" | "allow_always" | "deny" | "cancel";

export interface PermissionOption {
  id: string; // native option id, passed back verbatim
  label: string;
  decision: PermissionDecision;
}

// ---------------------------------------------------------------------------
// Normalized events
// ---------------------------------------------------------------------------

export interface EventEnvelope {
  rootsSessionId: string;
  instanceId: string;
  nativeSessionId?: string;
  turnId?: string;
  /** ms since epoch */
  ts: number;
  /** Monotonic per Roots session, assigned by the controller. */
  seq?: number;
  /** Provider-specific metadata worth keeping (ids, raw kinds). No secrets. */
  meta?: Record<string, unknown>;
}

export type ToolKind = "read" | "edit" | "execute" | "search" | "fetch" | "mcp" | "think" | "other";
export type ToolStatus = "pending" | "running" | "completed" | "failed";

export type AgentEventBody =
  | { type: "session.started"; nativeSessionId: string; modelId?: string; resumed: boolean }
  | { type: "session.updated"; title?: string; modelId?: string }
  | { type: "turn.started" }
  | { type: "message.delta"; messageId: string; text: string }
  | { type: "message.completed"; messageId: string; text: string }
  | { type: "reasoning.status"; text: string }
  | {
      type: "tool.started";
      toolCallId: string;
      kind: ToolKind;
      title: string;
      input?: string;
    }
  | { type: "tool.updated"; toolCallId: string; status?: ToolStatus; output?: string; title?: string }
  | {
      type: "tool.completed";
      toolCallId: string;
      status: "completed" | "failed";
      output?: string;
      /** Files touched, if known. */
      files?: string[];
    }
  | {
      type: "permission.requested";
      requestId: string;
      toolCallId?: string;
      title: string;
      detail?: string;
      options: PermissionOption[];
    }
  | { type: "permission.resolved"; requestId: string; decision: PermissionDecision; optionId?: string }
  | { type: "model.changed"; modelId: string }
  | {
      type: "usage.updated";
      inputTokens?: number;
      outputTokens?: number;
      costUsd?: number;
    }
  | { type: "turn.completed"; stopReason: "end_turn" | "max_tokens" | "refusal" | "other" }
  | {
      type: "execution.error";
      message: string;
      recoverable: boolean;
      /** The native session no longer exists, so the controller must forget it. */
      sessionGone?: boolean;
    }
  | { type: "execution.cancelled" };

export type AgentEvent = EventEnvelope & AgentEventBody;
export type AgentEventType = AgentEventBody["type"];

// ---------------------------------------------------------------------------
// Adapter contract
// ---------------------------------------------------------------------------

export interface AgentAdapter {
  readonly instanceId: string;
  readonly driverId: DriverId;

  detect(): Promise<AgentAvailability>;
  getCapabilities(): Promise<AgentCapabilities>;
  getAuthStatus(): Promise<AuthStatus>;
  listModels(): Promise<ModelInfo[]>;

  createSession(options: SessionOptions): Promise<AgentSession>;
  resumeSession?(nativeId: string, options: SessionOptions): Promise<AgentSession>;
  setModel?(session: AgentSession, modelId: string): Promise<void>;
  /** False when the process that held this session is gone. The controller then resumes it instead of reusing the handle. */
  isSessionLive?(session: AgentSession): boolean;

  /**
   * Run one turn. Must yield turn.started first and exactly one terminal event:
   * turn.completed | execution.error | execution.cancelled.
   * Envelope fields rootsSessionId/instanceId/turnId must be filled.
   */
  execute(session: AgentSession, request: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent>;

  respondToPermission?(requestId: string, optionId: string): Promise<void>;
  /** Answer a pending permission request with "cancelled" (never selects an option). */
  cancelPermission?(requestId: string): Promise<void>;
  cancel(session: AgentSession): Promise<void>;
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Driver definition
// ---------------------------------------------------------------------------

export interface DriverContext {
  /** Resolve a secret from OS keychain or env. Never logged or persisted. */
  getSecret(name: string): Promise<string | undefined>;
  /** Keychain write/delete (used by SIWC token refresh). Absent in tests that do not need it. */
  setSecret?(name: string, value: string): Promise<void>;
  deleteSecret?(name: string): Promise<boolean>;
  /** Non-secret preferences (SQLite). Never put tokens here. */
  prefs?: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  /** Roots data dir (for isolated agent homes etc.). */
  dataDir: string;
  log(msg: string): void;
}

export interface DriverDefinition {
  id: DriverId;
  displayName: string;
  /** Candidate executable names, first found on PATH wins. */
  executables: string[];
  authMethods: AuthMethodSpec[];
  /** Default auth method id. Must be "permitted" compliance. */
  defaultAuthMethodId?: string;
  createAdapter(instance: AgentInstanceConfig, ctx: DriverContext): AgentAdapter;
}
