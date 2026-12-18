# roots

<!-- Approved README artwork goes here: assets/branding/roots-readme.png (currently missing — see assets/branding/README.md) -->

Roots is a terminal-first, multi-agent coding interface in the Timber ecosystem. It drives the
coding agents you already have, such as Claude Code, OpenAI Codex, Cursor Agent, Grok Build and
OpenCode, from one inline terminal UI in the style of Claude Code. Each agent connects through its
documented integration. Roots keeps one persistent conversation per task. You can switch agents in
the middle of a conversation: Roots hands the transcript and project context to the next agent, and
resumes it all after a restart.

Roots does not replace these agents. File edits, shell commands, permissions and MCP stay with
whichever agent you select.

## Account safety first

Roots only uses authentication methods that providers document for third-party clients.
If a method is unclear, it is off until you opt in. If a provider's terms restrict a method, it is
disabled. Roots never reads agent credential files and never switches billing mode on its own.
Full evidence is in [docs/provider-compliance.md](docs/provider-compliance.md).

| Agent | Integration | Subscription | API key / BYOK |
|---|---|---|---|
| Claude Code | Claude Agent SDK, official `claude` binary (`--bare` mode with an API key) | Claude Code login: off by default, opt-in (status unclear). See the warning below. | `ANTHROPIC_API_KEY` (default, recommended) |
| Codex | Codex App Server (`codex app-server`) | ChatGPT plan: Sign in with ChatGPT (`chatgpt_siwc`, OpenAI's documented flow; needs an OpenAI client ID, live-unverified). Reusing the Codex CLI login (`chatgpt_login`): off by default, opt-in (status unclear) | `OPENAI_API_KEY`, or custom `model_providers` (OpenRouter, compatible, local) in an isolated `CODEX_HOME` |
| Cursor | ACP (`cursor-agent acp`) | Cursor login: **enabled** (documented for third-party clients) | `CURSOR_API_KEY` (billed by Cursor) |
| Grok Build | ACP (`grok agent stdio`) | `grok login`: off by default, opt-in (status unclear) | `XAI_API_KEY`, in an isolated `GROK_HOME` |
| OpenCode | ACP (`opencode acp`) | n/a | OpenCode's own provider config (billing shown as `unknown`) |
| Generic ACP | ACP | agent-specific, off until opt-in | agent-specific |

Roots cannot guarantee that a provider will never restrict an account. It reduces the risk with
documented integrations and conservative defaults.

> **Warning: Claude Code login mode (`claude_code_login`) may put your account at risk.**
> It is off by default, it is not recommended, and you must opt in per agent.
>
> In this mode Roots starts the official, unmodified `claude` binary and lets that binary use your own
> Claude login. Many multi-agent harness tools work the same way. But Anthropic's published terms
> restrict third-party use of plan credentials: its docs say third-party developers may not offer
> Claude.ai login or route requests through Free, Pro, Max or Ultra plan credentials on behalf of their
> users. Whether driving the official binary counts as that is not settled. No tool, Roots included,
> can guarantee that a provider will not restrict an account.
>
> The Anthropic API key is the safe route and stays the default. Use login mode only if you accept the risk.
>
> What Roots does and does not do in login mode: it never reads, copies, stores or forwards Claude
> credential files or tokens. It removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and cloud routing
> variables from the child environment so billing cannot silently move to an API key or cloud account.
> It stops the session if Claude reports that an API key is in use. It loads only your own user-level
> Claude settings, and the project's `.mcp.json` stays off unless you set `trustProjectMcp`.
>
> To opt in:
>
> ```
> roots auth use claude claude_code_login --confirm-billing-change
> roots auth optin claude claude_code_login
> roots agents set claude claudeConfigDir ~/.claude-personal   # optional: which Claude config dir to use
> ```
>
> Run `claude auth login` yourself first (with the same `CLAUDE_CONFIG_DIR`). To go back, run
> `roots auth use claude anthropic_api_key --confirm-billing-change`.

## Compatibility and verification status (2026-11-24, Linux)

| Agent | Implemented | Automated tests | Live-verified |
|---|---|---|---|
| Cursor | yes | yes | **yes**: prompts, file edits, multi-turn, handoff in and out |
| OpenCode | yes | yes | **yes**: prompts, handoff from Cursor (free `opencode/big-pickle` model) |
| Claude Code | yes | yes, with a mocked SDK | **no**: no `ANTHROPIC_API_KEY` was available |
| Codex | yes | yes, with a fake app-server | **partial**: app-server start, model list, thread start/resume checked. No turn run (no `OPENAI_API_KEY`) |
| Grok Build | yes | shared ACP tests | **no**: no `XAI_API_KEY`. Subscription mode not opted in |
| Generic ACP | yes | shared ACP tests | no |

## Install

Requirements: [Bun](https://bun.sh) ≥ 1.3, plus any of the agent CLIs above installed and signed in or configured.

```sh
git clone <this repo> roots && cd roots
bun install
bun link            # puts `roots` on your PATH (or run ./bin/roots)
# optional single binary:
bun run build       # -> dist/roots
```

## Use

```sh
cd your-project
roots                       # interactive, new session
roots -c                    # resume the latest session for this directory
roots --resume <session-id>
roots agents                # installed agents, auth readiness, billing mode
roots models cursor
roots sessions [--search text]
roots run "Implement X" --agent cursor [--model m] [--session id] [--allow-permissions]
```

Set up keys. They are stored in the OS credential store, never in Roots' database:

```sh
roots auth set-key ANTHROPIC_API_KEY
roots auth set-key OPENAI_API_KEY
roots auth status
roots auth use codex openai_api_key                         # change method (billing changes need --confirm-billing-change)
roots auth login codex                                      # Sign in with ChatGPT (needs ROOTS_OPENAI_SIWC_CLIENT_ID or pref siwc.clientId)
roots auth logout codex                                     # revoke and delete the SIWC tokens
roots auth optin codex chatgpt_login                        # unclear-status methods: explicit opt-in after reading the evidence
```

Interactive slash commands: `/help /agent /agents /model /models /new /resume /sessions /status
/auth /config /permissions /mcp /rename /clear /exit`. Keys:

- Enter sends. Ctrl+J or a trailing `\` inserts a newline.
- Esc interrupts a running turn.
- Ctrl+C clears the input. Press Ctrl+C twice to exit.

### How agent switching works

- `/agent codex` keeps the same Roots session.
- On your next message, Roots resumes Codex's own native session if it has one. Otherwise it creates one.
- Roots then sends a plain-text handoff in front of your prompt. The handoff contains the task, the recent transcript, the files touched, and the git status/diff stat.
- When an agent already saw part of the conversation, it gets only what happened since then. Context is never injected twice.
- Hidden reasoning and private agent state are not transferred. The files on disk are the shared source of truth.
- No extra model call is made to summarise.

## Development

```sh
bun test            # unit + integration tests (mock adapters; no credentials needed)
bunx tsc --noEmit
bun run scripts/smoke-adapter.ts cursor "Reply with: pong"   # live adapter smoke test
```

Layout:

- `src/core`: contracts, controller, compliance, handoff, permissions
- `src/harnesses`: claude, codex, acp, cursor, grok, opencode
- `src/storage`: SQLite + Drizzle, embedded migrations
- `src/config`: instances, preferences, keychain secrets
- `src/cli`: Ink UI and commands

The architecture uses a driver / instance / adapter-registry pattern and is local-first.

## Branding

The approved Roots artwork files are not yet in the repository. See
[assets/branding/README.md](assets/branding/README.md). Until they are added, the startup screen
shows a Unicode fallback. It is **not** the approved artwork.
