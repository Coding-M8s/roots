# Provider compliance matrix

Account safety is a release-blocking requirement for Roots. This file records, for every
provider, which authentication methods Roots enables, the evidence behind each decision, and
the known risks. The enforcement code is `src/core/compliance.ts`. If a provider changes its
terms, update both files together.

**Last verified: 2026-12-30 for every provider.** Quotes were taken from the pages on that date, except where a line gives its own date. A page that could not be read is named below.

**Update, 2026-12-30.** All cited pages were read again before the first release.
- No method changed its status.
- Cursor's general terms of service are now covered.
- Each provider section now says what the terms say about work that runs by itself.
- Some OpenAI quotes changed their wording on the pages. They are corrected.
- Open items for the owner are in the release checklist.
- Could not be read on 2026-12-30: https://x.ai/legal/terms-of-service (HTTP 403). It was never a source for this file.

**Update, 2026-12-24.**
- Antigravity: `antigravity_login` moved from unclear to permitted, also for work that runs by itself. The Gemini API key stays the default.
- Cursor: `cursor_login` stays unclear. The acceptable use policy and two forum replies are recorded.

**Update, 2026-12-18.**
- Cursor was renamed Grok Build on 2026-11-30. `cursor_login` moved from permitted to unclear (opt-in). `cursor_api_key` is now the default Cursor method.
- Grok Build (xAI CLI): Roots never uses the `grok.com` ACP auth method. API-key mode switches off Grok's loading of Claude and Cursor config.
- New driver `antigravity` (`agy acp`). It is live-unverified: `agy` is not installed on the development machine.
- Codex: Roots sends `approvalsReviewer: "user"`, so approvals always come to the user.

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
| Grok Build (Cursor) | ACP (`cursor-agent acp`) | Cursor login (`cursor_login`): **unclear, off by default, opt-in** | Cursor API key (`cursor_api_key`): permitted, default (billed by Cursor) | see README |
| Grok Build (xAI CLI) | ACP (`grok agent stdio`) | `grok login` subscription: **unclear, off by default** | `XAI_API_KEY`: permitted | see README |
| Antigravity | ACP (`agy acp`), **live-unverified** | Antigravity sign-in (`antigravity_login`): **permitted, not the default** | Gemini API key (`gemini_api_key`): permitted, default | see README |
| OpenCode | ACP (`opencode acp`) | Anthropic OAuth: **restricted, always refused**. Other OAuth logins (ChatGPT plan, Copilot, ...): **unclear, off by default** | API-key, local and OpenCode free/zen models: permitted | see README |
| Generic ACP | ACP | agent-specific: **unclear, off by default**. Claude wrappers: **restricted** | agent-specific | see README |

## Work that runs by itself

Schedules, pull request watch, `/goal`, tasks from other agents and `roots schedule serve` can start turns when nobody watches. Roots does not block this for any allowed method, including a login the user opted in to. `roots schedule add` prints a warning for an unclear method. Each section below says what the provider's pages say about it.

## Claude Code

- **Integration:** `@anthropic-ai/claude-agent-sdk`, which runs the unmodified official `claude` binary.
- **Subscription (Pro/Max/Team/Enterprise login), method `claude_code_login`: unclear. Off by default, opt-in only.** Status changed on 2026-11-27, see the decision below. The quotes below are unchanged and are the reason it is not recommended.
  - https://code.claude.com/docs/en/agent-sdk/overview: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods described in the Quickstart instead."
  - https://code.claude.com/docs/en/legal-and-compliance: "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens"
  - The same page says an end user may still sign in to the unmodified Claude Code binary with their own subscription. Roots cannot count on that: when Roots starts the binary for the user, it could count as routing requests through plan credentials. **Subscription users who want zero ambiguity should run `claude` directly.**
- **Decision (2026-11-27, product owner).** Roots offers an opt-in method, `claude_code_login`, that lets the Claude adapter use the user's own existing Claude Code login. Previously the method was `claude_subscription` and was disabled. Reasons: other agent harnesses drive the user's own login in the same way, by starting the official unmodified `claude` binary, and the legal page above explicitly allows an end user to sign in to that binary. Against that, the same page says third-party developers may not route requests through plan credentials, and it is not settled whether starting the binary for the user counts as that. Roots therefore marks the method `unclear`, keeps it off by default, shows this risk when the user opts in, and cannot guarantee Anthropic will not restrict the account. The API key stays the default and the recommended method.
- **Checked 2026-12-30:** both pages above. The quotes are unchanged.
- **Running Claude Code in a product** (https://code.claude.com/docs/en/legal-and-compliance, read 2026-12-30): "preinstalling or running Claude Code in your products or services (e.g. in hosted sandboxes or other agent infrastructure) requires agreeing to our Commercial Terms of Service and complying with the conditions below". The conditions say the binary must not be modified, and that customers "may not remove, disable, or restrict any authentication method built into it". They also say: "Each end user must authenticate with their own Anthropic API key, Claude subscription plan credentials, or 3P inference provider credential". It is not settled whether this applies to a program that runs on the user's own computer, or whether Roots' choice of one method per instance counts as restricting a method. This does not make `claude_code_login` permitted, because the ban on routing plan credentials is still on the same page.
- **Work that runs by itself.** The same page says: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK." The consumer terms (https://www.anthropic.com/legal/consumer-terms, effective 2025-10-08, read 2026-12-30) bar this: "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise." So the API key is the clear choice for work that runs by itself. With `claude_code_login` it is unclear.
- **Hard limits in login mode.**
  - Roots never reads, copies, stores or forwards Claude credential files or tokens. It only starts the `claude` binary, which uses its own login.
  - The child env drops `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and the Bedrock, Vertex and Foundry switches, so billing cannot silently become API or cloud billing. A `CLAUDE_CODE_OAUTH_TOKEN` that the user exported in their own shell passes through untouched. Roots never stores it or offers to.
  - `CLAUDE_CONFIG_DIR` is the instance's `claudeConfigDir` (set with `roots agents set <instance> claudeConfigDir <path>`, `-` clears), else the user's own environment value, else unset so `claude` uses its default.
  - No `--bare` flag is passed (it would skip the login). `settingSources` is `["user"]`, so only the user's own Claude settings load, never project settings. The project `.mcp.json` still needs `trustProjectMcp`.
  - At session start Roots checks the `apiKeySource` the SDK reports. It accepts only `none` (the SDK documents this as "no API key in use - e.g. claude.ai OAuth login, a bearer token, or a third-party cloud provider", https://code.claude.com/docs/en/agent-sdk/typescript, read 2026-12-30) and the legacy `oauth`. Any API-key source (`ANTHROPIC_API_KEY`, `apiKeyHelper`, `/login managed key`) aborts the turn with an error.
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
- **Approvals.** Roots sets the sandbox, the approval policy and the reviewer on every turn, so your own Codex config cannot loosen them. The access level decides the values: `ask` is a read-only sandbox, `edits` lets Codex write in the project, `auto` uses Codex's own reviewer agent (`approvalsReviewer: "auto_review"`), and `full` turns off the sandbox and all approvals. In `ask` and `edits`, every approval request comes to the user.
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
  - Sources (read 2026-12-30): https://developers.openai.com/siwc, https://developers.openai.com/siwc/token-sharing-open-source and its sub-pages `sign-in`, `profiles-and-sessions`, `token-reference`, `errors-and-recovery`, `codex-app-server`, `preview-limitations`, plus https://developers.openai.com/siwc/request-client-id.
  - Scope: "ChatGPT plan usage is an optional capability within Sign in with ChatGPT. In addition to identity scopes, your open-source app can request permission to use the user's ChatGPT plan for eligible Responses API requests. This does not grant access to their ChatGPT conversations or other account context." The pages are for "open-source and locally hosted apps".
  - Sign-in: system browser at `https://auth.openai.com/api/accounts/authorize` with PKCE `S256`, fresh `state` and `nonce`, scope `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`, `resource=https://api.openai.com/v1`, and a loopback `redirect_uri` on `127.0.0.1` ("Use an HTTP loopback callback on 127.0.0.1 from initial registration onward"). `ext_agent_host_id` is required: "Use an opaque value, not an email, user ID, or other user-identifying value". Roots persists a `urn:uuid:` UUIDv4 once per host (pref `siwc.hostId`). The page now prefers a key thumbprint and says "UUID-based host IDs remain supported".
  - Client ID: the docs say `client_id` is `dynamic_agent_client` for first-time registration and the callback returns the issued `client_id`; `agent_name_hint` is sent only then (Roots sends `roots`). Because the program is limited ("currently offered to a select group of commercial partners"), Roots requires an explicit configured client ID. Setting it to `dynamic_agent_client` opts in to dynamic registration. The issued ID is stored in pref `siwc.issuedClientId`.
  - Exchange and validation: POST form to `https://auth.openai.com/api/accounts/oauth/token` with `client_id`, `code`, `code_verifier`, `redirect_uri`, `resource`; "No client secret is required." Roots verifies the ID token signature against OpenAI's JWKS, issuer, audience (= issued client ID), expiry and nonce, and requires `chatgpt.tokens.use.direct` in the granted scopes ("A valid ID token alone does not authorize ChatGPT plan usage.").
  - Storage: "Keep access, refresh, and retained ID tokens in protected local ... storage" and "Never put access or refresh tokens in URLs". Roots stores them only in the OS keychain (`ROOTS_SIWC_ACCESS_TOKEN`, `ROOTS_SIWC_REFRESH_TOKEN`, `ROOTS_SIWC_ID_TOKEN`, `ROOTS_SIWC_EXPIRES_AT`, `ROOTS_SIWC_SCOPES`), never in SQLite.
  - Refresh: access tokens last one hour, refresh tokens 30 days and rotate. Roots POSTs `grant_type=refresh_token` with the saved issued `client_id`, no `scope`, and replaces access token, expiry, scopes and refresh token together. On `invalid_grant`, `refresh_token_reused` and the other terminal errors it clears the tokens and asks for a new sign-in; temporary failures keep them. Refresh is serialized across Roots programs on the computer by a lock file (`siwc.lock` in the data directory, no tokens in it): after getting the lock Roots reads the saved token again and skips the request if another program already renewed it. Sign-in and sign-out take the same lock. The operating system frees the lock if its holder dies, and a wait gives up with an error after 30 seconds.
  - Sign-out (`roots auth logout codex`): revokes the refresh token at the `revocation_endpoint` from `https://auth.openai.com/.well-known/openid-configuration` (retry with backoff), then clears the tokens. If revocation is not confirmed it says so. The client mapping and host ID are kept.
  - Codex app-server: "Set ACCESS_TOKEN in the app-server child process's environment to that value." Launch `codex app-server --listen stdio://` with `-c` overrides `model_provider=openai_chatgpt_plan`, `.name="ChatGPT plan"`, `.base_url="https://api.openai.com/v1"`, `.env_key="ACCESS_TOKEN"`, `.wire_api="responses"`, `.requires_openai_auth=false`, `.supports_websockets=false`. Roots passes the token only in the child environment, never argv. "Restart app-server with the updated `ACCESS_TOKEN`" on renewal, then `thread/resume` the saved thread; Roots does this before expiry and never under an active turn.
  - Preview limitations handled by Codex itself under this provider: `store: false` and `stream: true`, no `previous_response_id`, no WebSockets. Unsupported: image generation, file search, Code Interpreter, native computer use, hosted MCP/connectors, Responses `tool_search` ("Configurations that emit Responses `tool_search` will fail"). Shell, MCP and child-agent workflows work through function/custom tool calls. For `model/list`: "Treat it as a catalog, not an entitlement check".
  - Errors (`subscription_sharing_*`, 401/403/429/503): "ChatGPT plan usage errors stop inference. OpenAI does not silently switch the request to another billing path."; Roots surfaces them and does not retry or switch method.
  - Not verified live: the whole flow needs an OpenAI-issued client ID; unit tests use mocked fetch only. Request one at https://developers.openai.com/siwc/request-client-id (interest form: https://openai.com/form/sign-in-with-chatgpt-interest/). Whether Codex 0.171+ accepts these overrides with a real token is unchecked.
- **Checked 2026-12-30:** https://learn.chatgpt.com/docs/auth and the SIWC pages listed above, including https://developers.openai.com/siwc/request-client-id and the interest form. No status changed.
- **Work that runs by itself.** The auth page says: "Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs." For ChatGPT Enterprise it documents Codex access tokens "for trusted, non-interactive Codex local workflows". The SIWC pages we read say nothing about schedules. OpenAI's terms of use (rest-of-world version, https://openai.com/policies/row-terms-of-use/, effective 2026-01-01, read 2026-12-30) bar this: "Automatically or programmatically extract data or Output". We do not know how that applies to Codex with a ChatGPT plan. `chatgpt_login` stays unclear.

## Grok Build (Cursor)

- **Integration:** ACP, `cursor-agent acp` (also `agent acp`). Driver id `cursor`. Display name "Grok Build (Cursor)". Cursor was renamed Grok Build on 2026-11-30 (https://grok.com/news/cursor-is-now-grok-build).
- **Cursor API key: permitted, and the default.** `--api-key` / `CURSOR_API_KEY`, passed through the environment. Billed by Cursor. Evidence, read 2026-12-30 at https://docs.grok.com/build/agents-window/security/api-keys: "Lets the legacy CLI (`cursor-agent`) and the SDK sign in as you with the key, with the same access as a CLI login."
- **Cursor login (`cursor_login`): unclear. Off by default, opt-in only.** Changed on 2026-12-18. https://cursor.com/docs/cli/acp now redirects (308) to https://docs.grok.com/build/cli/headless-scripting#acp, and the quotes that allowed this method are gone ("ACP is intended for building custom clients and integrations", "Cursor CLI advertises `cursor_login` as the ACP auth method", "Build or use third-party integrations for your preferred development environment"). With no official statement left, Roots treats the login as unclear. The user signs in with `cursor-agent login`. Roots never sees the token.
- **Acceptable use policy** (https://cursor.com/acceptable-use-policy, updated 2026-08-11, read 2026-12-30). It bars "Accessing the Service through automated or non-human means, whether through a bot, script, or otherwise". It names no exception for the CLI. It applies to everyone "regardless of subscription tier or how the Service is accessed", so it also covers use with an API key.
- **Forum replies, read 2026-12-30.** They do not change the policy. [One](https://forum.cursor.com/t/acceptable-use-policy-question-tos/178633) (2026-11-17): "That line is there to stop bots and abuse (unattended bulk access, account farming, reselling access), not someone automating their own workflow for personal use." [Another](https://forum.cursor.com/t/bot-as-the-orchestrator-of-local-clis/169588) (2026-08-29): "Running tools installed on your machine, including Cursor CLI which is built for scripted use, is fine on our side, attended or not." The page does not mark the author of the second as staff.
- **How to turn the login on.** Run `roots auth use cursor cursor_login --confirm-billing-change`, then `roots auth optin cursor cursor_login`. When Cursor is not ready because `CURSOR_API_KEY` is missing, or because `cursor_login` is not opted in, the message shows these two commands.
- **Billing change.** The default method is now `cursor_api_key`. An existing setup that used the old default therefore stops with `CURSOR_API_KEY not set` and shows how to turn the login back on. It bills the API key only if `CURSOR_API_KEY` is already in the keychain or environment, and Roots still refuses that key while a Cursor login is stored. A stored instance without a method keeps the meaning `cursor_login`. That method, and a stored `cursor_login`, need the opt-in.
- **Names.** The ids `cursor` and `grok` did not change. A stored instance name is updated only if it equals the old default ("Cursor" or "Grok"). A custom name is kept.
- **Provider BYOK** (your own OpenAI or Anthropic keys): not available through the Cursor CLI. This is a known limitation.
- **General terms** (https://cursor.com/terms-of-service, updated 2026-09-03, read 2026-12-30). They include the acceptable use policy: "By using the Service, you agree to these Terms including our Acceptable Use Policy." Section 1.5 bars, among other things, "(ii) reproduce, modify, translate, or create derivative works of the Service" and "(viii) harvest, scrape, or extract data from the Service". We found no statement that permits or forbids a third-party client that starts the official CLI. Normal plan limits apply. `cursor_login` stays unclear.
- **Work that runs by itself.** The acceptable use policy line above is the strictest statement. The API keys page says a key "authenticates a script, service, or integration to the Grok Build API". A forum reply says scripted use of the CLI is fine "attended or not", but a forum reply does not change the policy. The same page lists a personal key for "Your own scripts, the legacy CLI (`cursor-agent`), and the SDK". So the API key is the better documented choice for work that runs by itself, though the policy line also covers it. With `cursor_login` it is unclear.
- **Checked 2026-12-30:** https://grok.com/news/cursor-is-now-grok-build, the API keys page, https://cursor.com/docs/cli/acp (still redirects), the two forum threads, the acceptable use policy and the general terms. The dashboard and Grok Bot terms are not covered.
- **`cursor_api_key` never falls back to a stored login.** `cursor-agent status` and ACP `initialize` do not show which credential wins (a bogus key still reports the stored login, checked live). After connecting, Roots runs `cursor-agent status` with the same environment. If a stored login is present and the output does not say it is using an API key, Roots refuses to run and tells you to run `cursor-agent logout` or to switch to `cursor_login`.
- **Cost of probing.** Roots does not create a throwaway ACP session to list models. It uses the `models` command or the model list of a real session.

## Grok Build (xAI CLI)

- **Integration:** ACP, `grok agent stdio`. Driver id `grok`. Display name "Grok Build (xAI CLI)". Checked with grok 1.0.116 against the official docs https://docs.grok.com/build/cli/headless-scripting: "Run `grok login` first, or set XAI_API_KEY."
- **xAI API key: permitted.** Roots calls `authenticate("xai.api_key")` with `_meta {headless: true}` when Grok advertises it. If Grok does not advertise it, Roots continues without it, as before.
- **Never `grok.com`.** Grok may advertise an ACP auth method with the id `grok.com`. It opens a browser login. Roots never calls it.
- **Subscription (`grok login`): unclear. Off by default.** No official statement on third-party clients using subscription login. Direct xAI API billing and Grok subscription access are different things, and Roots keeps them separate. If the user opts in, Roots calls `authenticate("cached_token")` with `_meta {headless: true}`. If Grok does not advertise `cached_token`, Roots stops with "Grok is not signed in. Run `grok login` in your terminal." The readiness check runs `grok models`. Output that contains "not authenticated" means not ready.
- **Isolation in API-key mode.** Roots runs Grok with an empty, Roots-owned `GROK_HOME` and a private leader socket. That is not enough: an empty `GROK_HOME` still loads MCP servers, hooks, rules, skills and agents from the user's Claude and Cursor config. Roots therefore sets the ten variables `GROK_{CLAUDE,CURSOR}_{SKILLS,RULES,AGENTS,MCPS,HOOKS}_ENABLED` to `0`, in this mode only. The page https://docs.grok.com/build/features/mcp-servers (read 2026-12-30) says Grok loads MCP config from Claude and Cursor files, and gives `[compat.claude] mcps = false` to turn that off. It does not name these ten variables.
- **Residual risk.** Claude plugins (with their hooks and MCP servers) and `~/.agents` skills still load. We found no general switch to stop that. A user who needs full isolation should not install such plugins or skills on the same machine.
- **Work that runs by itself** (https://docs.grok.com/build/cli/headless-scripting, read 2026-12-30): "Use headless mode for scripts, bots, or other machine-friendly tasks." That is about the CLI. It does not say that a subscription login may be used by another app. `grok_login` stays unclear. xAI's terms of service could not be read on 2026-12-30.
- **Checked 2026-12-30:** the headless page and https://docs.grok.com/build/features/mcp-servers. No status changed.

## Antigravity

**Live-unverified.** `agy` is not installed on the development machine (`/usr/bin/antigravity` is the IDE and is not used). All behaviour below is tested against fakes only.

- **Integration:** ACP, `agy acp` plus the instance args (https://antigravity.google/docs/acp, which redirects to https://antigravity.google/docs/ide/extensions/acp). Driver id `antigravity`, executable `agy`. Roots does not pass `--gemini-dir`, `--app-data-dir` or `AGY_*` storage settings, because they are not on the official page.
- **Terms** (https://antigravity.google/terms, read 2026-12-30). Permitted: "running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode". Prohibited: "using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime"; "modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend"; and "sharing, pooling, or reselling individual entitlements across multiple users". A violation can suspend Antigravity access.
- **FAQ** (https://antigravity.google/docs/faq, read 2026-12-30). To the question about headless mode from another harness: "Yes, running the unmodified Antigravity CLI in headless mode (agy -p)—including calling it as a tool or subagent from another harness—is permitted under our Terms of Service."
- **Gemini API key (`gemini_api_key`): permitted, and the default.** `GEMINI_API_KEY` goes in the child env only. Roots calls `authenticate("gemini-api-key")` even when `agy` does not advertise it. Limit: Roots cannot prove which credential `agy` uses when both a key and a stored Antigravity login exist. Roots strips the other variables below, but it cannot read `agy`'s choice.
- **Antigravity sign-in (`antigravity_login`): permitted. Not the default, because it changes who bills.** Roots never calls `authenticate` in this mode, because that would open a browser login. `agy` reuses its own login, and Roots never reads it. If `agy` answers with the ACP auth-required error (-32000), Roots shows "Antigravity is not signed in. Run `agy login` in your terminal."
- **Why the status changed (2026-12-24).** The login was opt-in because of a collaborator's reply of 2026-11-12 in https://github.com/google-antigravity/antigravity-cli/issues/1493. It did not allow `agy acp` as "a backend worker inside a third-party coding agent, autonomous agent harness, or background orchestrator" with a consumer sign-in. The reply cites FAQ text that is no longer on the page. The current terms and FAQ permit use from another harness, so Roots follows them. Remaining risk: Google has not withdrawn the reply. The thread was read again on 2026-12-30. It has no newer reply from a collaborator.
- **Launch limits.** With the sign-in, Roots starts only the `agy` on `PATH`, not a custom program. In both modes it refuses `--dangerously-skip-permissions`, `--input-format`, `--output-format`, `--json-schema`, `--remote-agent`, `--remote-control` and `--settings`.
- **Billing isolation.** In both modes Roots removes these inherited variables from the child env: `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_CLOUD_QUOTA_PROJECT`, `GOOGLE_GENAI_USE_VERTEXAI`, `GCLOUD_PROJECT`, `CLOUDSDK_CORE_PROJECT`, `GEMINI_HOME`, `AGY_ACP_CCPA_PROJECT` and `AGY_ACP_ENABLE_OAUTH`. `GEMINI_API_KEY` is removed too, except in the key mode where it is the selected secret.
- **Version gate.** Roots refuses `agy` below 1.5.1: "Roots needs Antigravity CLI 1.5.1 or later. Run the install command again: curl -fsSL https://antigravity.google/cli/install.sh | bash" It reads `agy --version` and the version in the ACP `initialize` reply (for example `1.5.22` or `agy_acp_server_1.5.22`). A version Roots cannot parse does not block.
- **Questions.** Permission requests whose `toolCallId` starts with `interaction_` are questions from the agent. Roots shows them as normal permission requests, with the option names unchanged. They are never answered automatically, at any access level.
- **Work that runs by itself.** Schedules, pull request watch, `/goal` and tasks from other agents work with both methods. `roots tasks` stays off until the user turns it on. The terms permit headless mode and calls from another harness. They do not name schedules. They also say "You are solely responsible for" the actions of an AI agent.
- **MCP servers:** configured in `~/.gemini/config/mcp_config.json`.
- **Checked 2026-12-30:** the ACP page, the terms, the FAQ and the issue thread. No status changed.

## OpenCode

- **Integration:** ACP, `opencode acp`. https://opencode.ai/docs/acp (now redirects to https://opencode.ai/docs/cli/acp/), read 2026-12-30: "OpenCode uses the provider credentials it already has."
- **Billing:** depends on OpenCode's provider configuration, so Roots shows it as `unknown`.
- **Provider gate.** OpenCode drives whatever credentials it holds, including a Claude Pro/Max login, a ChatGPT plan login and GitHub Copilot. Roots therefore checks the effective model before session creation, before a model switch and before every turn. Model ids have the form `provider/model`. If no model was selected, Roots checks the model the new session reports as current. It reads the login type from `opencode auth list` (never from `auth.json`) and decides:
  - `anthropic` with an OAuth login: always refused. This is restricted and has no opt-in (Anthropic's terms, above).
  - Any other OAuth login, or a credential type Roots does not recognise (ChatGPT plan, `github-copilot`, ...): refused unless the instance opted in to the `opencode_oauth_providers` method (status: unclear, evidence in `compliance.ts`). If a provider has both an API key and an OAuth login, Roots treats it as OAuth.
  - API-key logins, API keys from the environment, local providers (for example Ollama) and OpenCode's own free/zen models: allowed.
  - Model not known and any OAuth login exists: refused until you select an explicit model.
  - `opencode auth list` fails: refused (fail closed).
  - Refusals appear as an `execution.error` with the reason. Blocked models are listed with `(blocked: subscription login)` in their description.

- **Questions before actions.** OpenCode allows every tool by default and then reports nothing to Roots. Found in a live test on 2026-12-20 (OpenCode 2.6.4): a session at `ask` wrote a file with no question. Roots now reads the effective rules of each agent from `opencode debug agents --standalone`, turns each `allow` into `ask` except for tools that only read, and passes the result in `OPENCODE_CONFIG_CONTENT`. The `deny` rules of the user stay. It then reads the rules again. If a tool would still act without a question, or the rules cannot be read, Roots does not start OpenCode.
- **Project settings are off.** Roots sets `OPENCODE_CONFIG_PROJECT_DISABLE`, because a repository can ship an `opencode.json` that allows everything. `AGENTS.md` still loads.
- **OpenCode's own models and work that runs by itself.** OpenCode's terms of use (https://opencode.ai/legal/terms-of-service, effective 2026-11-25, read 2026-12-30) bar use that "automatically or programmatically extracts data or Output", and "any processes that run or are activated while you are not logged into the Services". They do not mention schedules in a client. These terms are about OpenCode's services, such as its own models. For other providers, the terms of that provider apply.

## Generic ACP

- Any ACP agent can be added with `roots agents add`. Auth is managed by the agent, and its compliance is unknown, so these instances are off until the user opts in. Check the agent's provider terms first, also for work that runs by itself. There is no single source to read. Last checked 2026-12-30: the rule did not change.
- **Denylist.** Wrappers that drive the Claude subscription are refused as restricted, and opting in does not enable them. Roots matches `/claude/i` against the basename of the executable and of each non-flag argument (for example `claude-code-acp`, `@zed-industries/claude-code-acp`, `claude-agent-acp`, or `npx -y @zed-industries/claude-code-acp`), and again against `agentInfo.name` and `agentInfo.title` that the agent reports in `initialize`. In the second case Roots stops the process before creating a session. The match is on names only, so a renamed wrapper can evade it: the opt-in is still your decision, and you should verify the agent's terms.

## Local data and process safety

- The data directory and the Codex and Grok homes are created with mode 0700. The database file is 0600.
- Event payloads, message text, handoff text and their metadata pass through `redactSecrets()` (`src/storage/redact.ts`) before they are written to SQLite. It removes common key formats (`sk-`, `sk-ant-`, `xai-`, GitHub tokens, AWS keys, JWTs, bearer tokens, PEM private keys) and `KEY=value` style assignments. This is pattern based and cannot catch every secret. Preferences and instance configs are stricter: they are refused if they contain a secret.
- **Access levels.** Every session starts with `ask` (or the default you set, which can never be `full`). `full` needs a confirmation in the interface. Claude Code and Codex enforce the level themselves. For ACP agents Roots answers for you: at `edits` it accepts a request only if the agent marks it as an edit and every listed file is in the project, after links are resolved, and not in `.git`. At `full` it accepts every request. It only ever selects "allow once". An ACP agent decides itself what it asks about, so for these agents a level limits only the actions that they report.
- At `ask`, ACP permission requests are never answered automatically. Options with an unknown ACP kind are never selected. To refuse, answer with the `__cancel__` option id (outcome `cancelled`).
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
- [x] Codex approvals always go to the user (`approvalsReviewer: "user"`).
- [x] Cursor: `cursor_api_key` is the default. `cursor_login` is unclear and needs an opt-in. A stored instance with no method does not move to the API key silently.
- [x] Grok: the `grok.com` ACP auth method is never called. API-key mode turns off Claude and Cursor config loading. The residual (Claude plugins, `~/.agents` skills) is documented.
- [x] Antigravity: `gemini_api_key` is the default. `antigravity_login` is permitted, and choosing it needs a billing confirmation. Both modes strip the Google and Gemini variables. The CLI version gate (1.5.1) and the launch limits are on.
- [x] Provider terms checked again on 2026-12-30.
- [ ] Owner decides: must the Roots maintainers agree to Anthropic's Commercial Terms, because Roots runs Claude Code? Does choosing one login method per instance "restrict" a built-in method? See Claude Code above.
- [ ] Owner decides: may schedules and other work that runs by itself keep using opted-in logins? Anthropic and Cursor have general bans on automated access.
- [ ] Antigravity is verified against a real `agy`. Not done: `agy` is not installed here.
