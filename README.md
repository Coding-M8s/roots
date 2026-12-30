# Roots

<!-- Approved README artwork goes here: assets/branding/roots-readme.png (currently missing, see assets/branding/README.md) -->

**One terminal. All your coding agents. One conversation.**

Start a task with one agent. Switch to a different agent in the middle. Roots gives the new agent the story so far.

Roots does not include an agent. It uses the agents that are already on your computer.

Roots is in beta.

## Install

```sh
curl -fsSL https://github.com/Coding-M8s/roots/releases/latest/download/install.sh | sh
```

For Linux (x64, arm64) and macOS (Apple Silicon). Windows is not supported yet. You need Git and one agent. Run the same line again to update.

## Connect one agent

1. Install the program of your agent: `claude`, `codex`, `cursor-agent`, `grok`, `agy` or `opencode`.
2. Run `roots setup`.
3. Answer the questions.

To see who bills you, or to use the manual commands, read [connect an agent](docs/guide.md#connect-an-agent).

## Start

```sh
cd ~/your-project
roots
```

Type what you want. Press Enter. Type `/agent` to switch agents, `/access` to set what needs a question, and `/help` for all commands. Read [the guide](docs/guide.md) for the rest.

Roots tells you when an agent is done or needs an answer. `/notify` changes how.

## Your accounts, your risk

**Does Roots resell anything?** No. Roots costs nothing. You pay your own providers.

**Does Roots follow the providers' terms?** Roots is built to stay inside the terms of Claude Code, Codex, Grok Build, Antigravity and OpenCode. It runs each provider's own program, its official binding, or the sign-in that the provider offers to other apps. It never copies a login out of a provider's program. It has no tool that rotates between accounts of one provider, because that can get accounts banned. Login methods that we are not sure about stay off until you turn them on.

**Can a provider still act against my account?** Yes. Terms change, and each provider decides how to apply its own terms. We follow them as well as we can, but we cannot promise what a provider will do. You use Roots with your own accounts, at your own risk.

For every login method, its rule and its source, read [docs/provider-compliance.md](docs/provider-compliance.md).

## What is tested

Claude Code, Codex and OpenCode were tested live on Linux. Other agents and features were tested less, or not at all. The macOS and Linux arm64 builds were not tested by hand. Read [what is tested](docs/guide.md#what-is-tested).

## Your data

Roots never reads the login files of your agents. It keeps conversations on your computer. Read [your data](docs/guide.md#your-data).

## Fix a problem

| Problem | Do this |
|---|---|
| `roots: command not found` | Run `export PATH="$HOME/.local/bin:$PATH"`. Add that line to `~/.zshrc` or `~/.bashrc`. |
| `INSTALLED` shows `no` | Install the program of that agent. Open a new terminal. |
| `AUTH` shows `not ready` | Read the `NOTE` column. Then run `roots setup`. |

For other problems, run `roots doctor`, or read [the guide](docs/guide.md#fix-a-problem).

## Remove

Run `rm ~/.local/bin/roots`. To delete your conversations too, read [update or remove](docs/guide.md#update-or-remove).

## For developers

`scripts/roots-dev` runs the newest `main` from source and needs Bun. Read [CONTRIBUTING.md](CONTRIBUTING.md).

## License and name

You can use, change and share Roots for free. You cannot sell it, or sell a service that is mostly Roots. The license is MIT with the Commons Clause: read [LICENSE](LICENSE).

The license covers the code only. It gives no right to the Roots name, logo or artwork. If you publish a changed version, give it a different name and say clearly that it is unofficial and not from the Roots project.
