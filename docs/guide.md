# Roots guide

This is the long reference. To install and start Roots, read the [README](../README.md).

## Connect an agent

You need only one agent. You can add more agents later.

Each agent has its own command-line program. Install that program first. Then run `roots setup` and answer the questions. To do it by hand, use **one** row:

| Agent | Program | Connection | Who bills you |
|---|---|---|---|
| Claude Code | `claude` | Run `roots auth set-key ANTHROPIC_API_KEY` | Anthropic, for each use |
| Codex | `codex` | Run `roots auth set-key OPENAI_API_KEY` | OpenAI, for each use |
| Grok Build (Cursor) | `cursor-agent` | Run `roots auth set-key CURSOR_API_KEY` | Cursor |
| Grok Build (xAI CLI) | `grok` | Run `roots auth set-key XAI_API_KEY` | xAI, for each use |
| Antigravity | `agy` 1.5.1 or later | Run `roots auth set-key GEMINI_API_KEY` | Google, for each use |
| OpenCode | `opencode` | Set up your provider in OpenCode | Your OpenCode provider |

Cursor is now named Grok Build. Roots shows the two Grok Build programs as two agents, `cursor` and `grok`.

`set-key` asks for your key. Paste the key and press Enter. Roots keeps the key in the password store of your computer.

Now examine the result:

```sh
roots agents
```

Look at the `AUTH` column. `ready` means that you can use the agent. If you see `not ready`, read the `NOTE` column. It tells you what to do.

To sign in, type `/login` in Roots. It lists each agent and who it is signed in as. Press Enter on an agent to run its own sign-in command. Roots never sees what you type. `roots login` does the same outside the chat. `/agents` shows one short line for each agent.

### Use your plan, not an API key

> **Warning: this can put your account at risk.**
> Except for Antigravity, these logins are off by default. Their providers do not clearly permit them in other apps.
> A provider can restrict your account, and Roots cannot prevent that.
> An API key is the safe choice. Read [the evidence](provider-compliance.md) before you continue.

If you accept the risk, run `roots setup`. Select the agent, then "Your plan login". Roots shows the evidence and asks you to type `yes`. It asks again before it changes who bills you.

#### By hand

Do these steps for one agent:

1. Log in with the agent's own program.
2. Select the login.
3. Permit the login. Roots shows the evidence and asks you to type `yes`.

**Claude Code**

```sh
claude auth login
roots auth use claude claude_code_login --confirm-billing-change
roots auth optin claude claude_code_login
```

**Codex**

```sh
codex login
roots auth use codex chatgpt_login --confirm-billing-change
roots auth optin codex chatgpt_login
```

**Grok Build (Cursor)**

```sh
cursor-agent login
roots auth use cursor cursor_login --confirm-billing-change
roots auth optin cursor cursor_login
```

**Grok Build (xAI CLI)**

```sh
grok login
roots auth use grok grok_login --confirm-billing-change
roots auth optin grok grok_login
```

**Antigravity**

Google permits this login, so step 3 is not necessary.

```sh
agy login
roots auth use antigravity antigravity_login --confirm-billing-change
```

To go back to an API key, use the key method of that agent:

```sh
roots auth use claude anthropic_api_key --confirm-billing-change
roots auth use codex openai_api_key --confirm-billing-change
roots auth use cursor cursor_api_key --confirm-billing-change
roots auth use grok xai_api_key --confirm-billing-change
roots auth use antigravity gemini_api_key --confirm-billing-change
```

For Cursor, also run `cursor-agent logout`. Roots refuses the key while a Cursor login exists.

Do you keep Claude in a different folder? Tell Roots:

```sh
roots agents set claude claudeConfigDir ~/.claude-personal
```

Do you have more than one Codex account? Choose the folder of the one to use:

```sh
roots agents set codex codexHome ~/.codex-personal
```

## Use Roots

Always start Roots in the folder of your project.

| You want to | Do this |
|---|---|
| Start a new conversation | `roots` |
| Continue the last conversation | `roots -c` |
| Switch to a different agent | Type `/agent`, then select one |
| Switch to a different model | Type `/model`, then select one |
| Find an old conversation | Type `/sessions`, then select one |
| See the agent, model and billing | Type `/status` |
| See all commands | Type `/help` |
| Stop the agent | Press Esc |
| Give the next task while the agent works | Type it and press Enter. Roots sends it when the agent is done |
| Correct the agent while it works | Type it and press Ctrl+T |
| Give the agent a file | Type `@` and the start of the name, then press Tab |
| Give the agent a copied image | Press Ctrl+V |
| Add a new line | Press Ctrl+J |
| Quit | Press Ctrl+C two times, or type `/exit` |

An agent asks for permission before it changes a file or runs a command. Read the request. Then select an answer.

### Set what the agent can do without a question

Type `/access` and select a level. The level is for this conversation only.

| Level | What the agent does |
|---|---|
| `ask` | Asks before it changes files or runs commands. All conversations start with this level. |
| `edits` | Changes files in the project without a question. Asks for other actions. |
| `auto` | A reviewer in the agent decides. Only Claude Code and Codex have this level. |
| `full` | Never asks. |

> **Warning: `full` removes all protection.**
> The agent can then delete files, run all commands and use your logged-in tools.
> Text on a web page or in a file can trick an agent. Use `full` only in a place where nothing can be lost.

### Plan before the agent changes files

Type `/plan <prompt>` with Claude or Codex. The agent reads the project and returns a plan. It cannot change files, at any access level.

- Type a message to revise the plan.
- Type `/plan` to accept or stop. You can also type `/plan accept` or `/plan stop`.
- Accept starts the work at your current access level.

Codex has a limit. Roots starts a Codex plan only when Codex confirms a read-only thread with all MCP servers off. If it does not, Roots sends nothing and tells you. Use Claude for the plan: type `/agent claude`, then `/plan` again.

### Work on two things at the same time

| You want to | Type |
|---|---|
| Start a second conversation. The first one continues to work | `/new` |
| Start a conversation with its own copy of the files and its own branch | `/worktree login-page` |
| See all conversations, and which one needs you | `/sessions` |
| Ask a short question without a change to this conversation | `/side What does this function do?` |
| Give the same task to two agents and compare | `/compare claude,codex Add a login page` |
| Copy this conversation | `/fork` |
| Go back to an earlier message. You can also put the files back | `/rewind` |
| Keep the agent at work until something is true | `/goal All tests pass` |

Two conversations in the same folder can overwrite each other's files. `/worktree` prevents that.

When you quit Roots, the work in all conversations stops. Your messages are saved.

### See and send your changes

| You want to | Type |
|---|---|
| See the changes. Press `c` on a line to write a comment for the agent | `/diff` |
| See only the last turn, or the full branch | `/diff turn` or `/diff branch` |
| Commit all changes | `/commit Add a login page` |
| Push the branch | `/push` |
| Open a pull request | `/pr create` |
| Let the agent repair failed checks and answer reviews | `/pr watch` |
| Start work on an issue | `/issue 42` |

In `/diff`, press `/` to search across files. Use `[` and `]` for the previous and next match. Press `w` to hide or show whitespace-only changes.

Use `/short-text claude haiku` to let Claude suggest session titles, commit messages and pull request text. This uses the selected plan or credits. You can edit Git drafts before confirming them. Use `/short-text off` to turn suggestions off.

Roots shows you what will occur and asks before each commit, push, pull request and merge. Pull requests and issues need the [GitHub CLI](https://cli.github.com) (`gh`) or the GitLab CLI (`glab`).

### Add commands for your project

Make a file with the name `roots.json` in your project:

```json
{
  "commands": [
    { "name": "test", "run": "bun test" },
    { "name": "setup", "run": "bun install", "onWorktree": true }
  ]
}
```

Type `/run test`. If the command fails, Roots puts the error in your next message. A command with `onWorktree` runs in each new worktree. Roots asks you one time before it runs these commands, and again when the file changes.

### Switch agents: an example

1. Type `Add a login page` and press Enter. Let the agent finish.
2. Type `/agent codex` and press Enter.
3. Type `Review the login page` and press Enter.

Codex now gets the task, the recent messages, the list of changed files and the Git status. It does not get the hidden reasoning of the first agent.

### Run one prompt without the interface

```sh
roots run "Explain this project" --agent cursor
```

In this mode, Roots refuses all permission requests. Do one of these:

- To get a question for each request, add `--allow-permissions`.
- To let the agent change project files, add `--access edits`.

Use `/keys` to see your shortcuts. To change one, type `/keys edit-prompt Alt+E`. Use `/keys edit-prompt default` to reset it. Stop, exit and permission keys stay fixed.

Pastes of 32 KB or more become text attachments. Press Alt+V to put the last paste back in the prompt, or use `/paste remove` to detach it.

Press Ctrl+X to edit your prompt in `$VISUAL` or `$EDITOR`. Save and close the editor to return to Roots. Press Enter when you are ready to send.

Use `/tools all`, `/tools failed` or `/tools none` to choose which tool calls Roots shows. Press Ctrl+O to open recent saved tool output. Use the arrow keys to scroll or choose another call.

Use `/effort` to pick a level for the current model. Roots remembers it for that agent and model. Use `/effort default` to reset it. For `roots run`, pass `--effort <level>`.

Other options: `--worktree`, `--attach <file>`, `--json` (events for scripts) and `--quiet`.

### Run prompts on a schedule

```sh
roots schedule add "weekdays 09:00" "List new issues that need an answer" --agent codex
roots schedule
```

Scheduled prompts run while Roots is open. To run them without the window, keep `roots schedule serve` open.

Nobody can answer a question in a scheduled run. Thus the agent can only read, unless you add `--access edits`.

### Share tools with all agents

```sh
roots mcp set-secret GITHUB_TOKEN
roots mcp add github --command github-mcp-server --env GITHUB_TOKEN --args stdio
```

Each agent then starts this MCP server. Roots keeps the secret in the password store of your computer.

An agent can also give work to your other agents. This is off by default, because it uses their plans or credit. To turn it on, run `roots tasks on`.

### Change the colors

Type `/theme light` for a white terminal, or `/theme none` for no colors. The default is `dark`. Roots also uses no colors when the `NO_COLOR` variable is set.

### Get told when an agent is done

Roots notifies you when a turn ends, fails, or needs an answer. It does not do this while your terminal reports that it has focus. Kitty, iTerm2, WezTerm and Ghostty show a desktop notification. Other terminals ring the bell, and inside tmux or screen you get only the bell.

Type `/notify bell` for the bell only, `/notify off` for nothing, or `/notify on` to go back.

The window title shows the state and the name of the conversation. A conversation name can come from your first message. Roots puts the old title back when you quit, if your terminal can do that.

### See what you use

Type `/usage` for tokens and cost. Type `/limits` for the limits of your plan. Roots counts only work that you do in Roots.

## Fix a problem

| Problem | Do this |
|---|---|
| `roots: command not found` | Run `export PATH="$HOME/.local/bin:$PATH"`. Add that line to `~/.zshrc` or `~/.bashrc`. |
| `INSTALLED` shows `no` | Install the program of that agent. Open a new terminal. |
| `AUTH` shows `not ready` | Read the `NOTE` column. Then do [Connect an agent](#connect-an-agent) again. |
| `this method is off until you opt in` | Run the `roots auth optin` command that Roots shows. |
| Roots cannot save your key | Your computer has no password store. Set the key as an environment variable, such as `export OPENAI_API_KEY=...`. |
| `cursor` worked before, but now it is `not ready` | The Cursor login is now off by default. Do the Grok Build (Cursor) steps in [Use your plan](#use-your-plan-not-an-api-key). |
| `This Claude session no longer exists` | Send your message again. Roots starts a new session with your conversation. |
| You want to see all login methods | Run `roots auth`. |
| You do not know what is wrong | Run `roots doctor`. |
| `cannot tell which kind of server` | Your Git server has its own name. Run `roots host git.example.com github` or `roots host git.example.com gitlab`. |
| An agent does not see a new MCP server or skill | Type `/reconnect`. |
| OpenCode ignores the `opencode.json` of your project | This is correct. A project could use it to turn off the questions. Put your settings in `~/.config/opencode/opencode.json`. `AGENTS.md` still works. |
| Codex now asks before it changes files | This is the new default. Type `/access edits`. |

## Update or remove

To update, run the install line in the [README](../README.md#install) again. To remove Roots:

```sh
rm ~/.local/bin/roots
```

Roots keeps your conversations in one folder. Delete this folder only if you want to delete **all** conversations:

- Linux: `~/.local/share/roots`
- macOS: `~/Library/Application Support/roots`

To delete a saved key, run `roots auth delete-key OPENAI_API_KEY`. Use the name of your key.

## What is tested

"Tested live" means that we used the real agent on Linux. The other parts have automated tests with a simulated agent only.

| Agent | Tested live |
|---|---|
| Claude Code | Yes, with a plan login: prompts, questions before changes, `/access edits`, corrections during a turn, questions from the agent, images, stop, resume, `/compact`, `/limits`, and switches to and from Codex |
| Codex | Yes, with a plan login: the same list, without questions from the agent |
| OpenCode | Yes, with a free model: prompts, questions before changes, `/access edits` and resume |
| Grok Build (Cursor) | Prompts, file changes and agent switches, before the latest changes |
| Grok Build (xAI CLI) | It starts. No prompt was sent. |
| Antigravity | No. We did not have the `agy` program. |

Not tested live yet:

- access levels `auto` and `full`
- schedules, `/goal` and work between agents
- pull requests and issues on GitHub and GitLab
- `/plan` with a real Codex, and with Claude after the latest changes
- `/notify` and the window title in real terminals
- `roots setup` with agents other than Claude Code, and with a key store that saves a key

The macOS and Linux arm64 builds are made automatically. They were not tested by hand.

## Your data

- Roots never reads the login files of your agents.
- Roots never changes who bills you unless you confirm it.
- Roots keeps snapshots of your project files in Git, under `refs/roots`, for `/rewind`. A normal `git push` does not send them. They can contain files that you did not commit.
- Roots keeps conversations on your computer. When you switch agents, the new agent gets the recent conversation.
- Roots removes common key formats before it saves text. It cannot find every secret, so do not paste secrets.

For all login methods, rules and risks, read [provider-compliance.md](provider-compliance.md).

## Run from source

You need [Bun](https://bun.sh) 1.3 or later and Git. `roots-dev` starts the newest `main` from GitHub, from its own copy. It updates itself each time it starts.

```sh
git clone https://github.com/Coding-M8s/roots.git ~/.local/share/roots-dev
mkdir -p ~/.local/bin
ln -s ~/.local/share/roots-dev/scripts/roots-dev ~/.local/bin/roots-dev
roots-dev --version
```

To remove it:

```sh
rm ~/.local/bin/roots-dev
rm -rf ~/.local/share/roots-dev
```

In a copy of the repository:

```sh
bunx tsc --noEmit                        # check types
bun test tests/sessions.test.ts          # run one test file
bun test                                 # run all tests (CI does this for you)
bun run build                            # make one program file: dist/roots
bun run scripts/smoke-adapter.ts cursor "Reply with: pong"   # send a real prompt
```

| Folder | Contents |
|---|---|
| `src/core` | Contracts, controller, login rules, handoff, permissions, Git, pull requests, schedules |
| `src/harnesses` | One adapter for each agent |
| `src/storage` | SQLite database |
| `src/config` | Settings and keys |
| `src/cli` | Terminal interface and commands |

To help with Roots, read [CONTRIBUTING.md](../CONTRIBUTING.md).

To add a different ACP agent, run `roots agents add <id> --command <program> --args <arguments>`. Then opt in to its login method.

The approved artwork is [not here yet](../assets/branding/README.md), so the start screen shows a temporary logo.
