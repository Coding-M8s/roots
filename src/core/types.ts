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
  /** Codex ChatGPT login mode only: CODEX_HOME folder that holds the login to use. */
  codexHome?: string;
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
  /** Which account the agent is signed in with. Shown on screen. Never logged or sent to an agent. Kept only in the local probe cache (see the controller). */
  account?: { label?: string; folder?: string };
}

/**
 * What an agent may do without asking the user.
 * - ask: asks before it edits files or runs commands. Always the default.
 * - edits: edits project files without asking; still asks before other actions.
 * - auto: the agent's own safety reviewer decides; it asks about risky actions. Only where the agent has one.
 * - full: never asks. The user must confirm this choice explicitly.
 */
export type AccessLevel = "ask" | "edits" | "auto" | "full";
export const ACCESS_LEVELS: readonly AccessLevel[] = ["ask", "edits", "auto", "full"];

/** A file the user attached to a prompt. Always a path on this machine. */
export interface Attachment {
  path: string; // absolute
  kind: "image" | "file";
  mimeType?: string;
}

/** An MCP server shared with every agent. `env`/`headers` values are already resolved here: never log or store them. */
export type SharedMcpServer =
  | { name: string; command: string; args: string[]; env: Record<string, string> }
  | { name: string; url: string; headers: Record<string, string> };

/** A slash command or skill the agent itself understands. */
export interface AgentCommand {
  /** Without the leading "/" or "$". */
  name: string;
  description?: string;
  kind: "command" | "skill";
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
  /** Access levels this agent can enforce. Absent means only "ask". */
  accessLevels?: AccessLevel[];
  /**
   * Who applies the access level. "agent": the adapter configures the agent itself.
   * "roots": the agent always asks and the controller answers for the user, per level.
   */
  accessEnforcedBy?: "agent" | "roots";
  /** A message can be added to the running turn (adapter.steer). */
  steer?: boolean;
  /** "/compact" sent as a raw command shortens the native context. */
  compact?: boolean;
  /** Can run an isolated, read-only planning turn. */
  plan?: boolean;
  /** Provider-specific extension flags. */
  extensions?: Record<string, unknown>;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
  resolvedModel?: string;
  effortLevels?: string[];
  defaultEffort?: string;
}

// ---------------------------------------------------------------------------
// Sessions and requests
// ---------------------------------------------------------------------------

export interface SessionOptions {
  rootsSessionId: string;
  cwd: string;
  modelId?: string;
  /** Default "ask". */
  access?: AccessLevel;
  /** Servers added on top of the ones the agent loads itself. */
  mcpServers?: SharedMcpServer[];
}

/** Live handle to a native agent session. Adapter-owned `native` payload. */
export interface AgentSession {
  rootsSessionId: string;
  instanceId: string;
  nativeSessionId: string;
  cwd: string;
  modelId?: string;
  mcpServers?: SharedMcpServer[];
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
  attachments?: Attachment[];
  /** Access level for this turn. Default "ask". May differ from the level the session started with. */
  access?: AccessLevel;
  effort?: string;
  plan?: boolean;
  /**
   * The prompt is one of the agent's own slash commands: deliver it verbatim, with nothing before it.
   * handoffContext is never set together with this.
   */
  rawCommand?: boolean;
}

export type PermissionDecision = "allow_once" | "allow_always" | "deny" | "cancel";

export interface PermissionOption {
  id: string; // native option id, passed back verbatim
  label: string;
  decision: PermissionDecision;
}

/** One question an agent asks the user during a turn. */
export interface AgentQuestion {
  id: string;
  text: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
  /** The user may type an answer that is not in `options`. */
  allowText?: boolean;
  /** The answer is sensitive: mask it on screen and never store it. */
  secret?: boolean;
  required?: boolean;
}
/** Question id -> chosen labels and/or typed text. */
export type QuestionAnswers = Record<string, string[]>;

/** One plan limit window reported by a provider. */
export interface LimitWindow {
  label: string; // "5 hours", "Weekly"
  usedPercent: number;
  /** ms since epoch */
  resetsAt?: number;
  /** Set when the window counts only one model or family, e.g. "opus" or "gpt-6.2-sol". */
  model?: string;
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
      /** Set when a subagent made this call: its name or short task. */
      subagent?: string;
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
      /** What the action does, when known. Needed for access level "edits" when Roots enforces it. */
      toolKind?: ToolKind;
      /** Absolute paths the action touches, only when the agent lists all of them. Roots never auto-accepts an edit without this. */
      paths?: string[];
      /** Set when a subagent asks. */
      subagent?: string;
    }
  | { type: "question.requested"; requestId: string; title?: string; questions: AgentQuestion[] }
  /** `answered: false` means the user dismissed it. Answers are never put in an event. */
  | { type: "question.resolved"; requestId: string; answered: boolean }
  | { type: "permission.resolved"; requestId: string; decision: PermissionDecision; optionId?: string }
  | { type: "model.changed"; modelId: string }
  | {
      type: "usage.updated";
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      /** This turn only, never a running total. */
      costUsd?: number;
      /** Tokens now in the model's context, and its size. */
      contextTokens?: number;
      contextWindow?: number;
    }
  | { type: "limits.updated"; windows: LimitWindow[] }
  /** The agent shortened its context. */
  | { type: "context.compacted" }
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
  /** Generate a small reply without tools or a saved session. */
  shortText?(modelId: string, prompt: string, signal: AbortSignal): Promise<string | undefined>;

  /** Start the connection now so the first turn does not wait for it. Creates no native session and sends nothing. */
  warmUp?(): Promise<void>;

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
  /** Answer a question; null dismisses it. */
  answerQuestion?(requestId: string, answers: QuestionAnswers | null): Promise<void>;
  /** Add a user message to the running turn. False when the agent did not take it (the controller then queues it). */
  steer?(session: AgentSession, text: string, attachments?: Attachment[]): Promise<boolean>;
  /** Commands and skills known so far. Must not start a turn or spend tokens. */
  listCommands?(cwd: string): Promise<AgentCommand[]>;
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
