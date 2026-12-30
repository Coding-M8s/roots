# Contribute to Roots

Open an issue before you change behavior. You can send small fixes and text corrections as a pull request immediately. Report security problems privately: see [SECURITY.md](SECURITY.md).

By sending a contribution you agree that it has the same [license](LICENSE) as Roots.

## Set up

```sh
bun install
bun run dev                      # start Roots from source
bunx tsc --noEmit                # check types
bun test tests/git.test.ts       # run the tests for the part that you changed
```

Do not run all tests on your computer for each change. GitHub runs them on each pull request.

## Tests

Tests must stay small and fast. A large set of tests is slow, fails at random and stops work.

Write a test for:

- a safety rule: access levels, logins, keys, billing, and anything that deletes or overwrites
- a bug that a person had, when the test fails without the fix
- the messages of a real agent, copied from a real run

Do not write a test for:

- colors, layout or images of the screen
- a rule that a different test already covers
- a coverage number. There is no coverage goal.

Limits:

- **One required check, one job.** No shards and no browsers.
- **All tests together take less than 60 seconds in CI.** CI stops them after 2 minutes. When you get near the limit, remove or join tests. Do not raise the limit.
- **A test that fails at random is fixed or removed the same day.** Do not run it again until it passes.
- To add a job, open an issue first. Name a real bug that the job would have found.

A simulated agent cannot find each problem. Before a release, send real prompts through each agent. Use the list in [What is tested](docs/guide.md#what-is-tested).

## Automatic work on GitHub

| Workflow | When | What |
|---|---|---|
| CI | Each pull request, and `main` | Types, tests and build on Linux. Required. |
| Platforms | Each Monday, or by hand | The same tests on macOS. By hand also on Windows. Not required. |
| Release | A tag such as `v0.2.0` | Builds the program and makes a draft release |
| Unblock issues | An issue closes | Removes `blocked` from issues that can start |

## Issues and milestones

- Each issue has one milestone. Milestones are in order: 01 is first.
- An issue that waits for a different issue has a "blocked by" link and the label `blocked`.
- An issue says the problem, the change, and "Done when" as a list.

## Make a release

1. Change `version` in `package.json`. Edit [docs/release-notes-beta.md](docs/release-notes-beta.md). Merge both.
2. Run `git tag v0.2.0 && git push origin v0.2.0`, with your version. The tag has the form `vX.Y.Z`.
3. Read the draft release on GitHub. It has the programs, `SHA256SUMS.txt`, `install.sh`, and the beta notes above the list of changes.
4. Publish it. Do not mark it as a pre-release: the install line downloads the latest full release.
