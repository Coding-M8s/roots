# Provider compliance matrix

Account safety is a release-blocking requirement for Roots. This file records, for every
provider, which authentication methods Roots enables, the evidence behind each decision, and
the known risks. The enforcement code is `src/core/compliance.ts`. If a provider changes its
terms, update both files together.

**Last verified: 2026-11-24.** Quotes were taken from official documentation on that date.

Roots does not guarantee that a provider will never restrict an account. It reduces risk by
using documented integrations only and by keeping unclear methods off by default.

## Policy

| Status | Meaning | Roots behaviour |
|---|---|---|
| permitted | The provider documents third-party use of this method. | Enabled. |
| unclear | No official statement either way. | Off by default. The user must opt in for each instance: `roots auth optin <instance> <method>`. |
| restricted | The provider's terms forbid it. | Hard-disabled. No opt-in exists. |

Roots never:

- reads, copies, or forwards an agent's credential files or OAuth tokens;
- impersonates an official client or calls private endpoints;
- passes "approve everything" flags to an agent;
- falls back from one auth method to another. A change of billing mode needs explicit confirmation;
- stores secrets in SQLite or logs. API keys go to the OS credential store (`Bun.secrets`) or come from environment variables.

## Summary

| Agent | Integration | Subscription | BYOK / API key | Technical status |
|---|---|---|---|---|
| Claude Code | Claude Agent SDK (spawns the official `claude` binary) | Claude Code login (`claude_code_login`): **unclear, off by default, opt-in** | Anthropic API key: permitted (default, recommended) | see README compatibility matrix |
| OpenAI Codex | Codex App Server (`codex app-server`, JSON-RPC) | ChatGPT plan via the Codex CLI login: **unclear, off by default**; via SIWC (`chatgpt_siwc`): **permitted, needs a client ID, live-unverified** | OpenAI API key or custom `model_providers`: permitted | see README |
| Cursor Agent | ACP (`cursor-agent acp`) | Cursor login (`cursor_login`): permitted | Cursor API key: permitted (billed by Cursor) | see README |
| Grok Build | ACP (`grok agent stdio`) | `grok login` subscription: **unclear, off by default** | `XAI_API_KEY`: permitted | see README |
| OpenCode | ACP (`opencode acp`) | Anthropic OAuth: **restricted, always refused**. Other OAuth logins (ChatGPT plan, Copilot, ...): **unclear, off by default** | API-key, local and OpenCode free/zen models: permitted | see README |
| Generic ACP | ACP | agent-specific: **unclear, off by default**. Claude wrappers: **restricted** | agent-specific | see README |

## Claude Code

- **Integration:** `@anthropic-ai/claude-agent-sdk`, which runs the unmodified official `claude` binary.
- **Subscription (Pro/Max/Team/Enterprise login), method `claude_code_login`: unclear. Off by default, opt-in only.** Status changed on 2026-11-27, see the decision below. The quotes below are unchanged and are the reason it is not recommended.
  - https://code.claude.com/docs/en/agent-sdk/overview: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods described in the Quickstart instead."
  - https://code.claude.com/docs/en/legal-and-compliance: "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens"
  - The same page says an end user may still sign in to the unmodified Claude Code binary with their own subscription. Roots cannot count on that: when Roots starts the binary for the user, it could count as routing requests through plan credentials. **Subscription users who want zero ambiguity should run `claude` directly.**
- **Decision (2026-11-27, product owner).** Roots offers an opt-in method, `claude_code_login`, that lets the Claude adapter use the user's own existing Claude Code login. Previously the method was `claude_subscription` and was disabled. Reasons: other agent harnesses drive the user's own login in the same way, by starting the official unmodified `claude` binary, and the legal page above explicitly allows an end user to sign in to that binary. Against that, the same page says third-party developers may not route requests through plan credentials, and it is not settled whether starting the binary for the user counts as that. Roots therefore marks the method `unclear`, keeps it off by default, shows this risk when the user opts in, and cannot guarantee Anthropic will not restrict the account. The API key stays the default and the recommended method.
- **Hard limits in login mode.**
  - Roots never reads, copies, stores or forwards Claude credential files or tokens. It only starts the `claude` binary, which uses its own login.
  - The child env drops `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and the Bedrock, Vertex and Foundry switches, so billing cannot silently become API or cloud billing. A `CLAUDE_CODE_OAUTH_TOKEN` that the user exported in their own shell passes through untouched. Roots never stores it or offers to.
  - `CLAUDE_CONFIG_DIR` is the instance's `claudeConfigDir` (set with `roots agents set <instance> claudeConfigDir <path>`, `-` clears), else the user's own environment value, else unset so `claude` uses its default.
  - No `--bare` flag is passed (it would skip the login). `settingSources` is `["user"]`, so only the user's own Claude settings load, never project settings. The project `.mcp.json` still needs `trustProjectMcp`.
  - At session start Roots checks the `apiKeySource` the SDK reports. It accepts only `none` (the SDK documents this as "no API key in use, e.g. claude.ai OAuth login") and the legacy `oauth`. Any API-key source (`ANTHROPIC_API_KEY`, `apiKeyHelper`, `/login managed key`) aborts the turn with an error.
  - Readiness comes from the binary's own `claude auth status --json`, run with the same environment. Roots reads only the `loggedIn` flag and the method name. If the command fails or its output cannot be parsed, Roots reports ready with the detail "login not verified".
  - Migration: stored instances that used the old `claude_subscription` method are moved to `claude_code_login`. Any old opt-in is dropped, so the user must opt in again.
  - Generic ACP agents with Claude in their name are still refused as restricted (the denylist below is unchanged). Use the Claude driver with login mode instead.
- **BYOK: permitted.** The user's own `ANTHROPIC_API_KEY`, from the keychain or the environment.
- **Enforcement (API-key mode):** The adapter refuses to start without an API key. It passes the key through the child environment. It also checks the `apiKeySource` the SDK reports at session start, and aborts if the source is `oauth` or anything other than an API key. A stored Claude login is therefore never used silently.
- **Project settings and MCP policy.** The adapter passes `settingSources: []`, so no settings file is read: not the project's `.claude/settings.json`, and not user or local settings. A repository can ship `permissions.allow` (which bypasses Roots' permission prompts), `env` (for example `ANTHROPIC_BASE_URL`, which would send your API key to another host) and `apiKeyHelper` (which runs a command). Roots refuses to load any of these.
  - What bare mode keeps: the project's `CLAUDE.md` (the working directory is passed with `--add-dir`) and your API key. What it drops: all settings files, hooks, plugins, auto-memory, LSP, user-level `~/.claude`, and the keychain.
  - The project's `.mcp.json` is not loaded by default. Set `trustProjectMcp: true` on the instance to load it. Roots then passes the parsed servers through the SDK `mcpServers` option and overrides `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` to an empty string in each stdio server's `env`. This is best effort: it depends on Claude Code merging that `env` over its own environment.
  - "Allow for this session" returns only session-scoped `addRules` permission updates. Suggestions that persist to a settings file, change the permission mode, or add directories are dropped.
- **Risk:** low with an API key. Usage is billed by Anthropic per token. In login mode the risk is account-level: Anthropic could restrict the account, and Roots cannot prevent that.

## OpenAI Codex

- **Integration:** Codex App Server (`codex app-server`), the documented protocol for embedding Codex in other products.
- **API key: permitted.** https://learn.chatgpt.com/docs/auth (formerly developers.openai.com/codex/auth): "Sign in with an API key for usage-based access". API-key instances run with a Roots-owned `CODEX_HOME` (`<data dir>/codex-home/<instance>`, mode 0700). Roots never reads or touches the user's `~/.codex/auth.json`.
- **Where the API key lives.** Roots does not call `account/login/start` for API-key instances, because that writes the key to `auth.json` in plaintext. Instead it starts `codex app-server` with `-c model_provider="roots"` and a `model_providers.roots` entry (`base_url` `https://api.openai.com/v1`, `wire_api` `responses`, `env_key` `OPENAI_API_KEY`) and puts the key only in the child's environment. We checked with Codex 0.171 that this authenticates without a login and writes no `auth.json`. The key therefore exists only in the OS credential store (or your environment) and in the Codex process environment (readable by your own user through `/proc/<pid>/environ`). If an `auth.json` exists in the Roots-owned home (from an older Roots version), it is deleted at start and on dispose. Not live-verified with a real key: model listing against this provider.
- **Config isolation.** Roots does not symlink your `config.toml`. It writes a filtered copy (file mode 0600) into the Roots-owned home. The copy keeps `mcp_servers` tables and a few harmless top-level keys. It drops `model`, `model_provider`, `model_providers`, `profiles`, `projects` and anything auth-related. It also pins `model_provider` with `-c`. Codex therefore cannot write back to your real config, and your config cannot re-route billing. The copy may contain MCP `env` values from your config, so treat the data directory as sensitive.
- **Custom providers (OpenRouter, compatible endpoints, local inference): permitted** through Codex's own `model_providers` configuration.
- **ChatGPT plan: unclear. Off by default.**
  - The docs say: "Codex supports two ways for a person to sign in … Sign in with ChatGPT for subscription access".
  - OpenAI also runs a separate "Sign in with ChatGPT" program for third-party apps (https://developers.openai.com/siwc). It covers "open-source and locally hosted apps". It needs a registered OAuth client, and the app must own and refresh its tokens. Roots does not have a registered client ID yet.
  - Reusing the Codex CLI's own sign-in from a third-party app is not addressed explicitly. Roots therefore treats it as unclear.
  - If the user opts in, Roots reuses the existing Codex login read-only. It never starts a login, and it never reads the token. Before every turn it checks that `account/read` reports `chatgpt`.
- **ChatGPT plan via Sign in with ChatGPT (SIWC): implemented, live-unverified until a client ID is issued.** Auth method `chatgpt_siwc`, compliance "permitted" but gated: it is usable only when a registered client ID is configured (`ROOTS_OPENAI_SIWC_CLIENT_ID` or prefs key `siwc.clientId`). Without one the adapter reports "not ready" and never falls back to another method. Roots uses its own OAuth client and tokens. It never uses the Codex CLI's client ID, `auth.json` or tokens. The Codex app-server runs in the Roots-owned `CODEX_HOME`.
  - Sources (read 2026-11-27): https://developers.openai.com/siwc, https://developers.openai.com/siwc/token-sharing-open-source and its sub-pages `sign-in`, `profiles-and-sessions`, `token-reference`, `errors-and-recovery`, `codex-app-server`, `preview-limitations`, plus https://developers.openai.com/siwc/request-client-id.
  - Scope: ChatGPT plan usage is "optional. It lets an open-source or locally hosted app use the user's ChatGPT plan for eligible Responses API requests", and "does not grant access to their ChatGPT conversations or other account context".
  - Sign-in: system browser at `https://auth.openai.com/api/accounts/authorize` with PKCE `S256`, fresh `state` and `nonce`, scope `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`, `resource=https://api.openai.com/v1`, and a loopback `redirect_uri` on `127.0.0.1` ("Don't use `localhost`"). `ext_agent_host_id` is required: "Use an opaque value, not an email, user ID, or other user-identifying value". Roots persists a `urn:uuid:` UUIDv4 once per host (pref `siwc.hostId`).
  - Client ID: the docs say `client_id` is `dynamic_agent_client` for first-time registration and the callback returns the issued `client_id`; `agent_name_hint` is sent only then (Roots sends `roots`). Because the program is limited ("currently offered to a select group of commercial partners"), Roots requires an explicit configured client ID. Setting it to `dynamic_agent_client` opts in to dynamic registration. The issued ID is stored in pref `siwc.issuedClientId`.
  - Exchange and validation: POST form to `https://auth.openai.com/api/accounts/oauth/token` with `client_id`, `code`, `code_verifier`, `redirect_uri`, `resource`; "No client secret is required." Roots verifies the ID token signature against OpenAI's JWKS, issuer, audience (= issued client ID), expiry and nonce, and requires `chatgpt.tokens.use.direct` in the granted scopes ("A valid ID token does not authorize plan usage").
  - Storage: "Keep access, refresh, and retained ID tokens in protected local ... storage" and "Never put access or refresh tokens in URLs". Roots stores them only in the OS keychain (`ROOTS_SIWC_ACCESS_TOKEN`, `ROOTS_SIWC_REFRESH_TOKEN`, `ROOTS_SIWC_ID_TOKEN`, `ROOTS_SIWC_EXPIRES_AT`, `ROOTS_SIWC_SCOPES`), never in SQLite.
  - Refresh: access tokens last one hour, refresh tokens 30 days and rotate. Roots POSTs `grant_type=refresh_token` with the saved issued `client_id`, no `scope`, and replaces access token, expiry, scopes and refresh token together. On `invalid_grant`, `refresh_token_reused` and the other terminal errors it clears the tokens and asks for a new sign-in; temporary failures keep them. Refresh is serialized in-process only; a cross-process lock is not implemented.
  - Sign-out (`roots auth logout codex`): revokes the refresh token at the `revocation_endpoint` from `https://auth.openai.com/.well-known/openid-configuration` (retry with backoff), then clears the tokens. If revocation is not confirmed it says so. The client mapping and host ID are kept.
  - Codex app-server: "Set the environment variable `ACCESS_TOKEN` ... in the app-server child process" and launch `codex app-server --listen stdio://` with `-c` overrides `model_provider=openai_chatgpt_plan`, `.name="ChatGPT plan"`, `.base_url="https://api.openai.com/v1"`, `.env_key="ACCESS_TOKEN"`, `.wire_api="responses"`, `.requires_openai_auth=false`, `.supports_websockets=false`. Roots passes the token only in the child environment, never argv. "Restart app-server with the updated `ACCESS_TOKEN`" on renewal, then `thread/resume` the saved thread; Roots does this before expiry and never under an active turn.
  - Preview limitations handled by Codex itself under this provider: `store: false` and `stream: true`, no `previous_response_id`, no WebSockets. Unsupported: image generation, file search, Code Interpreter, native computer use, hosted MCP/connectors, Responses `tool_search` ("Configurations that emit Responses `tool_search` will fail"). Shell, MCP and child-agent workflows work through function/custom tool calls. `model/list` "is a catalog, not an entitlement check".
  - Errors (`subscription_sharing_*`, 401/403/429/503): "ChatGPT plan errors stop inference. OpenAI doesn't switch the request to another billing path"; Roots surfaces them and does not retry or switch method.
  - Not verified live: the whole flow needs an OpenAI-issued client ID; unit tests use mocked fetch only. Request one at https://developers.openai.com/siwc/request-client-id (interest form: https://openai.com/form/sign-in-with-chatgpt-interest/). Whether Codex 0.171+ accepts these overrides with a real token is unchecked.

## Cursor

- **Integration:** ACP, `cursor-agent acp` (also `agent acp`).
- **Cursor login: permitted.** https://cursor.com/docs/cli/acp: "ACP is intended for building custom clients and integrations." "Cursor CLI advertises `cursor_login` as the ACP auth method." "Build or use third-party integrations for your preferred development environment." The user signs in with `cursor-agent login`. Roots never sees the token.
- **Cursor API key: permitted.** `--api-key` / `CURSOR_API_KEY`, passed through the environment. Billed by Cursor.
- **Provider BYOK** (your own OpenAI or Anthropic keys): not available through the Cursor CLI. This is a known limitation.
- **Not verified:** Cursor's general terms of service. The permission above rests only on the ACP product documentation (https://cursor.com/docs/cli/acp). We did not find, and did not verify, a statement about driving the Cursor subscription from a third-party client beyond that page. Normal Cursor plan limits apply. Treat this as lower assurance than the Claude and Codex entries.
- **`cursor_api_key` never falls back to a stored login.** `cursor-agent status` and ACP `initialize` do not show which credential wins (a bogus key still reports the stored login, checked live). After connecting, Roots runs `cursor-agent status` with the same environment. If a stored login is present and the output does not say it is using an API key, Roots refuses to run and tells you to run `cursor-agent logout` or to switch to `cursor_login`.
- **Cost of probing.** Roots does not create a throwaway ACP session to list models. It uses the `models` command or the model list of a real session.

## Grok Build

- **Integration:** ACP, `grok agent stdio`. https://docs.x.ai/build/cli/headless-scripting: "This runs Grok as an ACP agent over JSON-RPC on stdin/stdout." "Run `grok login` first, or set XAI_API_KEY."
- **xAI API key: permitted.**
- **Subscription (`grok login`): unclear. Off by default.** No official statement on third-party clients using subscription login. Direct xAI API billing and Grok subscription access are different things, and Roots keeps them separate.

## OpenCode

- **Integration:** ACP, `opencode acp`. https://opencode.ai/docs/acp: "OpenCode uses the provider credentials it already has."
- **Billing:** depends on OpenCode's provider configuration, so Roots shows it as `unknown`.
- **Provider gate.** OpenCode drives whatever credentials it holds, including a Claude Pro/Max login, a ChatGPT plan login and GitHub Copilot. Roots therefore checks the effective model before session creation, before a model switch and before every turn. Model ids have the form `provider/model`. If no model was selected, Roots checks the model the new session reports as current. It reads the login type from `opencode auth list` (never from `auth.json`) and decides:
  - `anthropic` with an OAuth login: always refused. This is restricted and has no opt-in (Anthropic's terms, above).
  - Any other OAuth login, or a credential type Roots does not recognise (ChatGPT plan, `github-copilot`, ...): refused unless the instance opted in to the `opencode_oauth_providers` method (status: unclear, evidence in `compliance.ts`). If a provider has both an API key and an OAuth login, Roots treats it as OAuth.
  - API-key logins, API keys from the environment, local providers (for example Ollama) and OpenCode's own free/zen models: allowed.
  - Model not known and any OAuth login exists: refused until you select an explicit model.
  - `opencode auth list` fails: refused (fail closed).
  - Refusals appear as an `execution.error` with the reason. Blocked models are listed with `(blocked: subscription login)` in their description.

## Generic ACP

- Any ACP agent can be added with `roots agents add`. Auth is managed by the agent, and its compliance is unknown, so these instances are off until the user opts in. Check the agent's provider terms first.
- **Denylist.** Wrappers that drive the Claude subscription are refused as restricted, and opting in does not enable them. Roots matches `/claude/i` against the basename of the executable and of each non-flag argument (for example `claude-code-acp`, `@zed-industries/claude-code-acp`, `claude-agent-acp`, or `npx -y @zed-industries/claude-code-acp`), and again against `agentInfo.name` and `agentInfo.title` that the agent reports in `initialize`. In the second case Roots stops the process before creating a session. The match is on names only, so a renamed wrapper can evade it: the opt-in is still your decision, and you should verify the agent's terms.

## Local data and process safety

- The data directory and the Codex and Grok homes are created with mode 0700. The database file is 0600.
- Event payloads, message text, handoff text and their metadata pass through `redactSecrets()` (`src/storage/redact.ts`) before they are written to SQLite. It removes common key formats (`sk-`, `sk-ant-`, `xai-`, GitHub tokens, AWS keys, JWTs, bearer tokens, PEM private keys) and `KEY=value` style assignments. This is pattern based and cannot catch every secret. Preferences and instance configs are stricter: they are refused if they contain a secret.
- ACP permission requests are never answered automatically. Options with an unknown ACP kind are never selected. To refuse, answer with the `__cancel__` option id (outcome `cancelled`).
- If an agent ignores `session/cancel` for 10 seconds, Roots kills the process and reports the turn as cancelled.
- Agent processes start in their own process group. On dispose Roots sends SIGTERM and then SIGKILL after 3 seconds to the whole group. A process exit hook also kills any live agent processes.

## Release checklist

- [x] Every enabled method has a documented integration path (above).
- [x] No credential extraction, auth spoofing, or subscription workarounds.
- [x] Unclear and restricted subscription methods are disabled by default. Restricted methods cannot be enabled. `claude_code_login` is unclear and needs an explicit opt-in.
- [x] Subscription and API-key modes are separate per instance. A billing change needs confirmation.
- [x] Roots never falls back to a separately billed API.
- [x] OpenCode cannot route Claude Pro/Max OAuth. Other OAuth logins need an explicit opt-in.
- [x] Generic ACP agents that wrap the Claude subscription are refused.
- [x] Claude never loads project settings or `.mcp.json` unless `trustProjectMcp` is set.
- [x] Codex API keys are not persisted to disk by Roots.
