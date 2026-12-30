Roots 0.1.0 is a beta.

## Install

```sh
curl -fsSL https://github.com/Coding-M8s/roots/releases/latest/download/install.sh | sh
```

This works on Linux (x64, arm64) and macOS (Apple Silicon). On Windows, use WSL.

## Your accounts, your risk

**Does Roots resell anything?** No. Roots costs nothing. You pay your own providers.

**Does Roots follow the providers' terms?** Roots is built to stay inside the terms of Claude Code, Codex, Grok Build, Antigravity and OpenCode. It runs each provider's own program, its official binding, or the sign-in that the provider offers to other apps. It never copies a login out of a provider's program. It has no tool that rotates between accounts of one provider, because that can get accounts banned. Login methods that we are not sure about stay off until you turn them on.

**Can a provider still act against my account?** Yes. Terms change, and each provider decides how to apply its own terms. We follow them as well as we can, but we cannot promise what a provider will do. You use Roots with your own accounts, at your own risk.

For every login method, its rule and its source, read [docs/provider-compliance.md](https://github.com/Coding-M8s/roots/blob/main/docs/provider-compliance.md).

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

## Security

To report a vulnerability, read [SECURITY.md](https://github.com/Coding-M8s/roots/blob/main/SECURITY.md).
