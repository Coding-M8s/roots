# Rules for coding agents

- Read [CONTRIBUTING.md](CONTRIBUTING.md). The section "Tests" is a limit, not advice.
- Run `bunx tsc --noEmit` and only the test files for the part that you changed. Never run the full suite on a person's computer.
- Do not add a test only because you changed code. Add one for a safety rule, a real bug, or a message copied from a real agent.
- Do not add CI jobs, shards, browsers, screenshots or coverage checks.
- `src/harnesses/codex/protocol` is generated. Do not edit it.
- Change `docs/provider-compliance.md` and `src/core/compliance.ts` together.
- Never read an agent's credential files, and never print a key.
- Write user text and documents in short, plain sentences.
