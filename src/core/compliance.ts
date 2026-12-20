/**
 * Central provider-compliance policy. Single place to disable an auth method
 * if a provider changes its terms. Evidence: docs/provider-compliance.md.
 *
 * Rules (fail closed):
 *  - restricted  -> never usable, no opt-in.
 *  - unclear     -> unusable unless the user explicitly opted in for that instance.
 *  - permitted   -> usable.
 *  - Roots never switches auth method / billing mode on its own.
 */
import type { AgentInstanceConfig, AuthMethodSpec, DriverId, ExecutionMode } from "./types.ts";

const DOC = "docs/provider-compliance.md";

export const AUTH_METHODS: Record<DriverId, AuthMethodSpec[]> = {
  claude: [
    {
      id: "anthropic_api_key",
      label: "Anthropic API key (BYOK)",
      mode: "api_key",
      compliance: "permitted",
      secretName: "ANTHROPIC_API_KEY",
      evidence: `${DOC}#claude-code — Agent SDK docs: "Use the API key authentication methods"`,
    },
    {
      id: "claude_code_login",
      label: "Claude Code login (your own claude.ai Pro/Max/Team login, opt-in)",
      mode: "subscription",
      compliance: "unclear",
      evidence: `${DOC}#claude-code — Claude Code legal & compliance: Anthropic "does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users". The same page lets an end user sign in to the unmodified Claude Code binary with their own plan. Roots only starts that official binary and never touches credentials, but whether that counts as routing is not settled.`,
      notes:
        "Off by default and not recommended. Anthropic's docs say third-party developers may not offer Claude.ai login or route requests through plan credentials. Other agent harnesses drive the user's own Claude Code login this way, but Roots cannot guarantee Anthropic will not restrict the account. Use an Anthropic API key for zero ambiguity.",
    },
  ],
  codex: [
    {
      id: "openai_api_key",
      label: "OpenAI API key (BYOK)",
      mode: "api_key",
      compliance: "permitted",
      secretName: "OPENAI_API_KEY",
      evidence: `${DOC}#openai-codex — Codex auth docs: "Sign in with an API key for usage-based access"`,
    },
    {
      id: "codex_provider_key",
      label: "Custom provider via Codex model_providers (OpenRouter, compatible, local)",
      mode: "api_key",
      compliance: "permitted",
      secretName: "ROOTS_CODEX_PROVIDER_KEY",
      evidence: `${DOC}#openai-codex — Codex config: model_providers with env_key`,
    },
    {
      id: "chatgpt_login",
      label: "ChatGPT plan (reuse your Codex CLI sign-in)",
      mode: "subscription",
      compliance: "unclear",
      evidence: `${DOC}#openai-codex — OpenAI documents "Sign in with ChatGPT" for open-source/local apps via a registered OAuth client; reusing the Codex CLI's own login from a third-party app is not explicitly addressed`,
      notes: "Off by default. Requires explicit opt-in.",
    },
    {
      id: "chatgpt_siwc",
      label: "ChatGPT plan (Sign in with ChatGPT, OpenAI's documented third-party flow)",
      mode: "subscription",
      compliance: "permitted",
      evidence: `${DOC}#openai-codex — OpenAI SIWC docs (https://developers.openai.com/siwc/token-sharing-open-source): open-source and locally hosted apps may "use their ChatGPT plan for eligible AI requests" after the user signs in. Roots uses its own OAuth client, never the Codex CLI's.`,
      notes:
        "Usable only when an OpenAI-registered SIWC client ID is configured (ROOTS_OPENAI_SIWC_CLIENT_ID or prefs siwc.clientId); the adapter reports not-ready otherwise. Sign in with `roots auth login codex`. Never falls back to another method.",
    },
  ],
  cursor: [
    {
      id: "cursor_api_key",
      label: "Cursor API key (CURSOR_API_KEY)",
      mode: "api_key",
      compliance: "permitted",
      secretName: "CURSOR_API_KEY",
      evidence: `${DOC}#grok-build-cursor — https://docs.grok.com/build/agents-window/security/api-keys: "Lets the legacy CLI (\`cursor-agent\`) and the SDK sign in as you with the key, with the same access as a CLI login."`,
      notes: "Billed by Cursor. Cursor does not accept third-party model provider keys via the CLI.",
    },
    {
      id: "cursor_login",
      label: "Cursor account (cursor_login via `agent login`, opt-in)",
      mode: "subscription",
      compliance: "unclear",
      evidence: `${DOC}#grok-build-cursor — Cursor became Grok Build on 2026-11-30. The old ACP page (cursor.com/docs/cli/acp) now redirects to docs.grok.com/build/cli/headless-scripting#acp, and the quotes that allowed cursor_login are gone.`,
      notes: "Off by default. Requires explicit opt-in.",
    },
  ],
  grok: [
    {
      id: "xai_api_key",
      label: "xAI API key (BYOK)",
      mode: "api_key",
      compliance: "permitted",
      secretName: "XAI_API_KEY",
      evidence: `${DOC}#grok-build-xai-cli — Grok Build headless docs: "Run grok login first, or set XAI_API_KEY"`,
    },
    {
      id: "grok_login",
      label: "Grok/X subscription (grok login)",
      mode: "subscription",
      compliance: "unclear",
      evidence: `${DOC}#grok-build-xai-cli — no official statement on third-party clients using subscription login`,
      notes: "Off by default. Requires explicit opt-in.",
    },
  ],
  antigravity: [
    {
      id: "gemini_api_key",
      label: "Gemini API key (GEMINI_API_KEY)",
      mode: "api_key",
      compliance: "permitted",
      secretName: "GEMINI_API_KEY",
      evidence: `${DOC}#antigravity — Antigravity terms (https://antigravity.google/terms): permitted is "running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol)". Live-unverified: agy is not installed here. Roots cannot prove which credential agy uses when both a key and a stored login exist.`,
      notes: "Billed by Google through the Gemini API. The key goes to the child env only.",
    },
    {
      id: "antigravity_login",
      label: "Antigravity sign-in (your own `agy` login, opt-in)",
      mode: "subscription",
      compliance: "unclear",
      evidence: `${DOC}#antigravity — the terms allow wrapping the unmodified harness through ACP but prohibit "using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime". A repository collaborator's reply of 2026-11-12 (google-antigravity/antigravity-cli#1493) allows interactive clients where a human drives the session, but not autonomous or background use.`,
      notes: "Off by default. Roots never authenticates for you: agy reuses its own login. Live-unverified.",
    },
  ],
  opencode: [
    {
      id: "opencode_providers",
      label: "OpenCode's configured providers (API keys / local)",
      mode: "unknown",
      compliance: "permitted",
      evidence: `${DOC}#opencode — OpenCode ACP docs: "OpenCode uses the provider credentials it already has"`,
      notes:
        "API-key, local and OpenCode free/zen models only. Anthropic OAuth (Claude Pro/Max) is always refused; other OAuth logins need the opencode_oauth_providers opt-in.",
    },
    {
      id: "opencode_oauth_providers",
      label: "OpenCode OAuth/subscription logins (ChatGPT plan, GitHub Copilot, ...)",
      mode: "subscription",
      compliance: "unclear",
      evidence: `${DOC}#opencode — OpenCode ACP docs: "OpenCode uses the provider credentials it already has"; whether each provider permits driving its plan login through a third-party client is not documented (Anthropic explicitly forbids it)`,
      notes:
        "Off by default. Opt-in applies to non-Anthropic OAuth providers only. Anthropic OAuth (Claude Pro/Max) is restricted and cannot be enabled.",
    },
  ],
  acp: [
    {
      id: "acp_agent_managed",
      label: "Agent-managed authentication",
      mode: "unknown",
      compliance: "unclear",
      evidence: `${DOC}#generic-acp — depends on the agent; verify its provider terms. Wrappers around the Claude subscription (executable or ACP agentInfo.name matching /claude/i, e.g. claude-code-acp, @zed-industries/claude-code-acp, claude-agent-acp) are refused as restricted and cannot be opted into`,
      notes: "Off by default. Opt in per instance after checking the agent's terms. Claude-named agents are refused (Anthropic terms).",
    },
  ],
  mock: [
    { id: "mock", label: "Mock (tests only)", mode: "local", compliance: "permitted", evidence: "tests" },
  ],
};

export function defaultAuthMethodId(driverId: DriverId): string | undefined {
  return AUTH_METHODS[driverId].find((m) => m.compliance === "permitted")?.id;
}

export function findAuthMethod(driverId: DriverId, methodId: string | undefined): AuthMethodSpec | undefined {
  if (!methodId) return undefined;
  return AUTH_METHODS[driverId].find((m) => m.id === methodId);
}

export type AuthGate =
  | { allowed: true; method: AuthMethodSpec; mode: ExecutionMode }
  | { allowed: false; method?: AuthMethodSpec; reason: string };

// ---------------------------------------------------------------------------
// Generic ACP denylist: Claude-subscription wrappers
// ---------------------------------------------------------------------------

const CLAUDE_NAME = /claude/i;
const CLAUDE_WRAPPER_REASON =
  "Claude-based ACP agents (claude-code-acp, @zed-industries/claude-code-acp, claude-agent-acp, ...) are refused: they drive the Claude subscription login, which Anthropic's terms restrict for third-party apps. Use the Claude driver with an Anthropic API key instead.";

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** Reason string if a generic ACP instance's executable/args look like a Claude wrapper. */
export function acpDenylistReason(instance: Pick<AgentInstanceConfig, "executable" | "args">): string | undefined {
  const names = [instance.executable, ...(instance.args ?? []).filter((a) => !a.startsWith("-"))].filter((x): x is string => !!x);
  // Match on basenames so a project path containing "claude" does not trip the list.
  return names.some((n) => CLAUDE_NAME.test(baseName(n))) ? CLAUDE_WRAPPER_REASON : undefined;
}

/** Same check against the name an ACP agent reports in `initialize` (agentInfo.name / title). */
export function acpAgentInfoDenylistReason(agentInfo: { name?: unknown; title?: unknown } | undefined | null): string | undefined {
  const names = [agentInfo?.name, agentInfo?.title].filter((x): x is string => typeof x === "string");
  return names.some((n) => CLAUDE_NAME.test(n)) ? `${CLAUDE_WRAPPER_REASON} (agent reported itself as "${names[0]}")` : undefined;
}

// ---------------------------------------------------------------------------
// OpenCode provider gate
// ---------------------------------------------------------------------------

export type OpencodeCredType = "oauth" | "api" | "env" | "other";
export interface OpencodeCredential {
  /** Normalized provider id as used in model ids, e.g. "openai", "github-copilot". */
  provider: string;
  type: OpencodeCredType;
}

const OPENCODE_NAME_ALIASES: Record<string, string> = {
  "github copilot": "github-copilot",
  "copilot": "github-copilot",
  "chatgpt": "openai",
  "opencode zen": "opencode",
};

function providerIdFromName(name: string): string {
  const n = name.trim().toLowerCase();
  return OPENCODE_NAME_ALIASES[n] ?? n.replace(/\s+/g, "-");
}

/**
 * Parse `opencode auth list` (never auth.json). Lines look like `●  OpenAI oauth` /
 * `●  OpenRouter api`; an "Environment" section lists env-var based providers.
 */
export function parseOpencodeAuthList(output: string): OpencodeCredential[] {
  if (/^\s*\[/.test(output)) return parseOpencodeAuthJson(output);
  const out = parseOpencodeAuthText(output);
  // Fail closed: text that lists something Roots cannot read must not count as "no logins" (OpenCode 2.6 changed the format).
  if (!out.length && /\S/.test(output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\s│┌└├]|credentials|environment|\b0\b|variables?|~?\/\S+/gi, ""))) {
    throw new Error("Roots cannot read the login list of this OpenCode version");
  }
  return out;
}

/** `opencode auth list --format json` (OpenCode 2.6+): providers with their connections. */
export function parseOpencodeAuthJson(output: string): OpencodeCredential[] {
  const list: unknown = JSON.parse(output);
  if (!Array.isArray(list)) throw new Error("unexpected OpenCode login list");
  return list.flatMap((p: any) => (Array.isArray(p?.connections) ? p.connections : []).map((c: any): OpencodeCredential => ({
    provider: String(p.id ?? providerIdFromName(String(p.name ?? ""))),
    type: c?.type === "env" ? "env" : c?.method === "oauth" ? "oauth" : c?.method === "key" || c?.method === "api" ? "api" : "other",
  })));
}

function parseOpencodeAuthText(output: string): OpencodeCredential[] {
  const clean = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const out: OpencodeCredential[] = [];
  let section: "credentials" | "env" = "credentials";
  for (const raw of clean.split("\n")) {
    const line = raw.replace(/^[\s│┌└├]+/, "").trim();
    if (!line) continue;
    if (/^environment\b/i.test(line)) section = "env";
    else if (/^credentials\b/i.test(line)) section = "credentials";
    const m = /^[●◆•*-]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const body = m[1]!;
    if (section === "env") {
      // `●  OpenAI OPENAI_API_KEY` -> everything before the env-var token is the provider name.
      const parts = body.split(/\s+/);
      if (parts.length > 1 && /^[A-Z][A-Z0-9_]+$/.test(parts[parts.length - 1]!)) parts.pop();
      out.push({ provider: providerIdFromName(parts.join(" ")), type: "env" });
      continue;
    }
    const tm = /^(.*\S)\s+(oauth|api|wellknown|[a-z]+)$/i.exec(body);
    if (!tm) continue;
    const t = tm[2]!.toLowerCase();
    out.push({ provider: providerIdFromName(tm[1]!), type: t === "oauth" ? "oauth" : t === "api" ? "api" : "other" });
  }
  return out;
}

export type OpencodeModelGate = { allowed: true; reason?: undefined } | { allowed: false; reason: string; restricted: boolean };

/** Provider part of a `provider/model` id. */
export function opencodeProviderOf(modelId: string | undefined): string | undefined {
  if (!modelId) return undefined;
  const i = modelId.indexOf("/");
  return i > 0 ? modelId.slice(0, i).toLowerCase() : undefined;
}

/**
 * Decide whether OpenCode may run `modelId` given its credential list.
 *  - anthropic + OAuth: always refused (restricted).
 *  - any other OAuth / unrecognized credential type: refused unless the instance opted in to opencode_oauth_providers.
 *  - API-key, env-key, local and OpenCode's own models: allowed.
 *  - unknown model: refused if ANY OAuth credential exists (cannot prove which provider will be used).
 */
export function evaluateOpencodeModel(
  instance: Pick<AgentInstanceConfig, "optedInAuthMethods">,
  modelId: string | undefined,
  creds: OpencodeCredential[],
): OpencodeModelGate {
  const optedIn = (instance.optedInAuthMethods ?? []).includes("opencode_oauth_providers");
  const subscriptionish = (c: OpencodeCredential) => c.type === "oauth" || c.type === "other";
  const provider = opencodeProviderOf(modelId);
  const reasonFor = (prov: string): OpencodeModelGate => {
    if (prov === "anthropic") {
      return {
        allowed: false,
        restricted: true,
        reason: `OpenCode would use a Claude Pro/Max login for "anthropic" models. Anthropic's terms forbid routing plan credentials through third-party tools, so Roots refuses this. Use an Anthropic API key (opencode auth login, choose API key) or pick another model.`,
      };
    }
    if (optedIn) return { allowed: true };
    return {
      allowed: false,
      restricted: false,
      reason: `OpenCode provider "${prov}" is signed in with a subscription/OAuth login. Roots does not drive subscription logins through third-party clients unless you opt in (roots auth optin <instance> opencode_oauth_providers, after reading docs/provider-compliance.md). Use an API key for "${prov}" or pick another model.`,
    };
  };
  if (!provider) {
    const bad = creds.find(subscriptionish);
    if (!bad) return { allowed: true };
    if (creds.some((c) => subscriptionish(c) && c.provider === "anthropic")) return reasonFor("anthropic");
    if (optedIn) return { allowed: true };
    return {
      allowed: false,
      restricted: false,
      reason: `Roots cannot tell which provider OpenCode will use for its default model, and OpenCode holds an OAuth/subscription login ("${bad.provider}"). Select an explicit model first (/model).`,
    };
  }
  const forProvider = creds.filter((c) => c.provider === provider);
  // Fail closed: any OAuth credential for this provider counts, even next to an API key.
  if (forProvider.some(subscriptionish)) return reasonFor(provider);
  return { allowed: true };
}

/**
 * Why a login must not be used for work nobody is driving (schedules, pull request watch, goals, tasks from another agent),
 * or undefined when it may. Google allows its sign-in in other clients only while a person drives the session.
 */
export function unattendedRefusal(instance: AgentInstanceConfig): string | undefined {
  if ((instance.authMethodId ?? defaultAuthMethodId(instance.driverId)) !== "antigravity_login") return undefined;
  return `${instance.displayName} uses the Antigravity sign-in, which Google allows only while you drive the session yourself. Use a Gemini API key for work that runs by itself: roots auth use ${instance.id} gemini_api_key --confirm-billing-change`;
}

/** Decide whether an instance may run with its selected auth method. */
export function checkAuthAllowed(instance: AgentInstanceConfig): AuthGate {
  if (instance.driverId === "acp") {
    const denied = acpDenylistReason(instance);
    if (denied) {
      const method = AUTH_METHODS.acp[0];
      return { allowed: false, method: method ? { ...method, compliance: "restricted" } : undefined, reason: denied };
    }
  }
  const methodId = instance.authMethodId ?? defaultAuthMethodId(instance.driverId);
  const method = findAuthMethod(instance.driverId, methodId);
  if (!method) return { allowed: false, reason: `Unknown auth method "${methodId}" for ${instance.driverId}.` };
  if (method.compliance === "restricted") {
    return {
      allowed: false,
      method,
      reason: `${method.label} is disabled: provider terms restrict third-party use. ${method.notes ?? ""}`.trim(),
    };
  }
  if (method.compliance === "unclear" && !(instance.optedInAuthMethods ?? []).includes(method.id)) {
    // Cursor moved to the API key by default: say exactly how to turn the login back on.
    const optin =
      instance.driverId === "cursor" && method.id === "cursor_login"
        ? `Turn it on with \`roots auth use ${instance.id} cursor_login --confirm-billing-change\` and then \`roots auth optin ${instance.id} cursor_login\`, only after reading ${DOC}.`
        : `Opt in with \`roots auth optin ${instance.id} ${method.id}\` only after reading ${DOC}.`;
    return {
      allowed: false,
      method,
      reason: `${method.label} is off by default: third-party use is not clearly permitted by the provider. ${optin}`,
    };
  }
  return { allowed: true, method, mode: method.mode };
}

/** Refuse a change of billing mode unless the caller passes explicit confirmation. */
export function assertNoSilentBillingChange(
  previous: ExecutionMode | undefined,
  next: ExecutionMode,
  explicitlyConfirmed: boolean,
): void {
  if (previous && previous !== next && previous !== "unknown" && !explicitlyConfirmed) {
    throw new Error(
      `Billing mode would change from ${previous} to ${next}. Roots will not switch billing silently; confirm explicitly.`,
    );
  }
}

export const RISK_NOTICE =
  "Roots cannot guarantee any provider will not restrict an account. It only uses documented integrations and keeps unclear methods off by default.";
