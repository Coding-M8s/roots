import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "../src/core/git.ts";
import { createHosting, diffPrState, providerFromUrl, type PrInfo, type Runner } from "../src/core/hosting.ts";

const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "roots-host-home-")); dirs.push(home);
  for (const k of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) saved[k] = process.env[k];
  process.env.HOME = home; process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig"); process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const ID = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
async function repo(origin: string, branch = "feat") {
  const d = mkdtempSync(join(tmpdir(), "roots-host-")); dirs.push(d);
  await gitOk(d, ["init", "-q", "-b", "main"]);
  writeFileSync(join(d, "a"), "a");
  await gitOk(d, ["add", "."]); await gitOk(d, ["commit", "-q", "-m", "i"], { env: ID });
  await gitOk(d, ["remote", "add", "origin", origin]);
  if (branch !== "main") await gitOk(d, ["checkout", "-q", "-b", branch]);
  return d;
}
type Call = { cmd: string; args: string[]; input?: string };
function fake(handler: (c: Call) => { code?: number; stdout?: string; stderr?: string } | undefined = () => undefined) {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, o) => {
    const c = { cmd, args, input: o.input }; calls.push(c);
    if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
    const r = handler(c) ?? {};
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}
const ghPr = (o: Record<string, unknown> = {}) => ({
  number: 7, url: "https://github.com/o/r/pull/7", title: "T", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "feat", headRefOid: "abcdef1234567890",
  statusCheckRollup: [
    { name: "build", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
    { name: "slow", status: "IN_PROGRESS", conclusion: "" }, { context: "ci/legacy", state: "SUCCESS" },
  ],
  reviewDecision: "CHANGES_REQUESTED", comments: [{}, {}], body: "desc", ...o,
});

describe("provider detection", () => {
  test("from remote URLs", () => {
    expect(providerFromUrl("git@github.com:o/r.git")).toBe("github");
    expect(providerFromUrl("https://github.com/o/r")).toBe("github");
    expect(providerFromUrl("ssh://git@gitlab.example.com/o/r.git")).toBe("gitlab");
    expect(providerFromUrl("https://example.org/o/r")).toBeUndefined();
  });
  test("missing or signed-out CLI names the exact command", async () => {
    const d = await repo("https://github.com/o/r.git");
    const missing = createHosting(async () => ({ code: 127, stdout: "", stderr: "gh: command not found" }));
    await expect(missing.getPr(d, 1)).rejects.toThrow("gh is not installed. Install it from https://cli.github.com, then run: gh auth login");
    const out = createHosting(async () => ({ code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts" }));
    await expect(out.getPr(d, 1)).rejects.toThrow("Run: gh auth login");
    const gl = await repo("git@gitlab.com:o/r.git");
    await expect(createHosting(async () => ({ code: 1, stdout: "", stderr: "" })).getPr(gl, 1)).rejects.toThrow("Run: glab auth login");
    const none = await repo("https://example.org/x.git");
    await expect(out.getPr(none, 1)).rejects.toThrow("only GitHub (gh) and GitLab (glab)");
  });
});

describe("github", () => {
  test("createPr sends the body on stdin, refuses on the default branch", async () => {
    const d = await repo("https://github.com/o/r.git");
    const f = fake(() => ({ stdout: "https://github.com/o/r/pull/42\n" }));
    const h = createHosting(f.run);
    expect(await h.createPr(d, { title: "-weird title", body: "hello `$(rm -rf /)`", draft: true })).toEqual({ url: "https://github.com/o/r/pull/42", number: 42 });
    const c = f.calls.find((x) => x.args[0] === "pr")!;
    expect(c.args).toContain("--title=-weird title");
    expect(c.args).toContain("--base=main");
    expect(c.args).toContain("--draft");
    expect(c.input).toBe("hello `$(rm -rf /)`");
    const m = await repo("https://github.com/o/r.git", "main");
    await expect(createHosting(f.run).createPr(m, { title: "t", body: "" })).rejects.toThrow("default branch");
    await expect(h.createPr(d, { title: "t", body: "", base: "--x" })).rejects.toThrow('must not start with "-"');
  });
  test("getPr normalises fields and checks", async () => {
    const d = await repo("git@github.com:o/r.git");
    const h = createHosting(fake(() => ({ stdout: JSON.stringify(ghPr()) })).run);
    const p = await h.getPr(d, "https://github.com/o/r/pull/7");
    expect(p).toMatchObject({ number: 7, state: "open", draft: false, mergeable: "mergeable", headBranch: "feat", headSha: "abcdef1234567890", reviewDecision: "changes_requested", commentCount: 2, body: "desc" });
    expect(p.checks).toEqual({ passed: 2, failed: 1, pending: 1, failedNames: ["lint"] });
    await expect(h.getPr(d, "--json")).rejects.toThrow('must not start with "-"');
    await expect(h.getPr(d, "javascript:alert(1)")).rejects.toThrow("not a pull request number or URL");
  });
  test("findPr prefers open; listPrs; comments are merged and sorted", async () => {
    const d = await repo("https://github.com/o/r.git");
    const f = fake((c) => {
      if (c.args[0] === "pr" && c.args[1] === "list") return { stdout: JSON.stringify([ghPr({ number: 1, state: "MERGED" }), ghPr({ number: 2 })]) };
      if (c.args[0] === "api") {
        const path = c.args.at(-1)!;
        if (path.endsWith("/pulls/7/comments")) return { stdout: JSON.stringify([[{ user: { login: "ann" }, body: "inline", created_at: "2026-01-02T00:00:00Z", path: "a.ts", line: 4 }]]) };
        if (path.endsWith("/issues/7/comments")) return { stdout: JSON.stringify([[{ user: { login: "bob" }, body: "convo", created_at: "2026-01-01T00:00:00Z" }]]) };
        return { stdout: JSON.stringify([[{ user: { login: "cy" }, body: "lgtm", submitted_at: "2026-01-03T00:00:00Z" }, { user: { login: "dee" }, body: "", submitted_at: "2026-01-04T00:00:00Z" }]]) };
      }
    });
    const h = createHosting(f.run);
    expect((await h.findPr(d))!.number).toBe(2);
    expect(f.calls.find((c) => c.args[1] === "list")!.args).toContain("--head=feat");
    expect((await h.listPrs(d)).map((p) => p.number)).toEqual([1, 2]);
    const cm = await h.prComments(d, 7);
    expect(cm.map((c) => [c.author, c.path, c.line])).toEqual([["bob", undefined, undefined], ["ann", "a.ts", 4], ["cy", undefined, undefined]]);
  });
  test("mergePr refuses when the head moved, and is pinned to the head otherwise", async () => {
    const d = await repo("https://github.com/o/r.git");
    const f = fake((c) => (c.args[1] === "view" ? { stdout: JSON.stringify(ghPr()) } : undefined));
    const h = createHosting(f.run);
    await expect(h.mergePr(d, 7, { method: "squash", expectedHeadSha: "1111111" })).rejects.toThrow("changed since you looked");
    expect(f.calls.some((c) => c.args[1] === "merge")).toBe(false);
    await h.mergePr(d, 7, { method: "squash", expectedHeadSha: "abcdef1" });
    expect(f.calls.find((c) => c.args[1] === "merge")!.args).toEqual(["pr", "merge", "7", "--squash", "--match-head-commit=abcdef1234567890"]);
    await expect(h.mergePr(d, 7, { method: "merge", expectedHeadSha: "" })).rejects.toThrow("expectedHeadSha is required");
    const closed = createHosting(fake(() => ({ stdout: JSON.stringify(ghPr({ state: "CLOSED" })) })).run);
    await expect(closed.mergePr(d, 7, { method: "merge", expectedHeadSha: "abcdef1" })).rejects.toThrow("closed, not open");
  });
  test("comment, checkout, diff, issues", async () => {
    const d = await repo("https://github.com/o/r.git");
    const f = fake((c) => {
      if (c.args[0] === "issue" && c.args[1] === "list") return { stdout: JSON.stringify([{ number: 3, title: "bug", url: "u", state: "OPEN", author: { login: "z" }, labels: [{ name: "bug" }] }]) };
      if (c.args[0] === "issue") return { stdout: JSON.stringify({ number: 3, title: "bug", url: "u", state: "CLOSED", author: { login: "z" }, labels: [{ name: "bug" }], body: "b", comments: [{ author: { login: "q" }, body: "c", createdAt: "2026-01-01T00:00:00Z" }] }) };
      if (c.args[1] === "diff") return { stdout: "diff --git" };
    });
    const h = createHosting(f.run);
    await h.commentPr(d, 7, "thanks");
    expect(f.calls.find((c) => c.args[1] === "comment")).toMatchObject({ args: ["pr", "comment", "7", "--body-file=-"], input: "thanks" });
    await h.checkoutPr(d, 7);
    expect(f.calls.at(-1)!.args).toEqual(["pr", "checkout", "7"]);
    expect(await h.prDiff(d, 7)).toBe("diff --git");
    expect(await h.listIssues(d, { search: "-x label:bug", limit: 5 })).toEqual([{ number: 3, title: "bug", url: "u", state: "open", author: "z", labels: ["bug"] }]);
    expect(f.calls.find((c) => c.args[1] === "list")!.args).toContain("--search=-x label:bug");
    const i = await h.getIssue(d, 3);
    expect(i).toMatchObject({ state: "closed", body: "b", labels: ["bug"], comments: [{ author: "q", body: "c" }] });
  });
  test("a failing gh surfaces its message", async () => {
    const d = await repo("https://github.com/o/r.git");
    const h = createHosting(fake(() => ({ code: 1, stderr: "GraphQL: Could not resolve to a PullRequest" })).run);
    await expect(h.getPr(d, 99)).rejects.toThrow("Could not resolve");
  });
});

describe("gitlab", () => {
  test("uses glab and maps merge request fields", async () => {
    const d = await repo("git@gitlab.com:o/r.git");
    const f = fake((c) => c.args[0] === "mr" && c.args[1] === "create" ? { stdout: "https://gitlab.com/o/r/-/merge_requests/5\n" }
      : c.args[1] === "view" ? { stdout: JSON.stringify({ iid: 5, web_url: "u", title: "t", state: "opened", draft: true, has_conflicts: true, source_branch: "feat", sha: "dead", description: "d", user_notes_count: 3, head_pipeline: { status: "failed" } }) } : undefined);
    const h = createHosting(f.run);
    expect(await h.createPr(d, { title: "t", body: "b" })).toEqual({ url: "https://gitlab.com/o/r/-/merge_requests/5", number: 5 });
    expect(f.calls.every((c) => c.cmd === "glab")).toBe(true);
    const p = await h.getPr(d, 5);
    expect(p).toMatchObject({ number: 5, state: "open", draft: true, mergeable: "conflicting", headSha: "dead", commentCount: 3 });
    expect(p.checks.failed).toBe(1);
  });
});

describe("diffPrState", () => {
  const base: PrInfo = {
    number: 7, url: "u", title: "t", state: "open", draft: false, mergeable: "mergeable", headBranch: "feat", headSha: "aaaaaaa1",
    checks: { passed: 1, failed: 0, pending: 1, failedNames: [] }, commentCount: 0, body: "",
  };
  test("no change is silent", () => expect(diffPrState(base, { ...base })).toEqual([]));
  test("describes each kind of change", () => {
    expect(diffPrState(base, { ...base, checks: { passed: 1, failed: 1, pending: 0, failedNames: ["lint"] } })).toEqual(["Checks failed: lint."]);
    expect(diffPrState(base, { ...base, checks: { passed: 2, failed: 0, pending: 0, failedNames: [] } })).toEqual(["All checks passed."]);
    expect(diffPrState(base, { ...base, mergeable: "conflicting" })).toEqual(["The branch now has merge conflicts."]);
    expect(diffPrState({ ...base, mergeable: "conflicting" }, base)).toEqual(["Merge conflicts are resolved."]);
    expect(diffPrState(base, { ...base, commentCount: 2, reviewDecision: "approved" })).toEqual(["The pull request was approved.", "2 new comments."]);
    expect(diffPrState(base, { ...base, headSha: "bbbbbbb2" })).toEqual(["New commit pushed (bbbbbbb)."]);
    expect(diffPrState(base, { ...base, state: "merged", commentCount: 5 })).toEqual(["Pull request #7 was merged."]);
    expect(diffPrState(base, { ...base, state: "closed" })).toEqual(["Pull request #7 was closed."]);
  });
});
