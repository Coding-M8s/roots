import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cp from "../src/core/checkpoints.ts";
import { aheadBehind, commit, currentBranch, defaultBranch, diff, git, gitOk, isDirty, isRepo, log, push, repoRoot, suggestCommitMessage } from "../src/core/git.ts";

const saved: Record<string, string | undefined> = {};
let home: string;
const dirs: string[] = [];
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "roots-git-home-"));
  for (const k of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) saved[k] = process.env[k];
  process.env.HOME = home; process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig"); process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  for (const d of [home, ...dirs]) rmSync(d, { recursive: true, force: true });
});

const ID = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
const mk = () => { const d = mkdtempSync(join(tmpdir(), "roots-git-")); dirs.push(d); return d; };
async function repo(commitFirst = true) {
  const d = mk();
  await gitOk(d, ["init", "-q", "-b", "main"]);
  if (commitFirst) {
    writeFileSync(join(d, "a.txt"), "one\n");
    await gitOk(d, ["add", "."]);
    await gitOk(d, ["commit", "-q", "-m", "init"], { env: ID });
  }
  return d;
}
/** Everything a checkpoint must never change. */
async function guard(d: string) {
  return JSON.stringify([
    readFileSync(join(d, ".git", "index")).toString("hex"),
    (await git(d, ["rev-parse", "HEAD"])).stdout, (await git(d, ["branch", "-a"])).stdout, (await git(d, ["stash", "list"])).stdout,
  ]);
}

describe("git basics", () => {
  test("repo queries", async () => {
    const d = await repo();
    expect(await isRepo(d)).toBe(true);
    expect(await isRepo(mk())).toBe(false);
    expect(await repoRoot(join(d, "."))).toBe(await repoRoot(d));
    expect(await currentBranch(d)).toBe("main");
    expect(await defaultBranch(d)).toBe("main");
    expect(await isDirty(d)).toBe(false);
    writeFileSync(join(d, "n.txt"), "x");
    expect(await isDirty(d)).toBe(true);
    expect(await aheadBehind(d)).toBeUndefined();
    await gitOk(d, ["checkout", "-q", "--detach"]);
    expect(await currentBranch(d)).toBeUndefined();
  });
  test("log, and unborn repo", async () => {
    const d = await repo();
    const [e] = await log(d, 5);
    expect(e!.subject).toBe("init");
    expect(e!.author).toBe("T");
    expect(Math.abs(e!.ts - Date.now())).toBeLessThan(60_000);
    expect(await log(await repo(false), 5)).toEqual([]);
  });
  test("rejects option-looking values and bad refs", async () => {
    const d = await repo();
    await expect(diff(d, { kind: "branch", base: "--output=/tmp/x" })).rejects.toThrow('must not start with "-"');
    await expect(diff(d, { kind: "range", from: "-x", to: "HEAD" })).rejects.toThrow('must not start with "-"');
    await expect(diff(d, { kind: "commit", sha: "zzzz" })).rejects.toThrow("not a commit sha");
    await expect(diff(d, { kind: "range", from: "nope", to: "HEAD" })).rejects.toThrow('unknown revision "nope"');
  });
});

describe("diff", () => {
  test("uncommitted: staged, unstaged, untracked, without touching the index", async () => {
    const d = await repo();
    writeFileSync(join(d, "a.txt"), "one\ntwo\n");
    writeFileSync(join(d, "staged.txt"), "s\n");
    await gitOk(d, ["add", "staged.txt"]);
    writeFileSync(join(d, "new.txt"), "n1\nn2\n");
    const before = await guard(d);
    const r = await diff(d, { kind: "uncommitted" });
    expect(await guard(d)).toBe(before);
    const by = Object.fromEntries(r.files.map((f) => [f.path, f]));
    expect(by["a.txt"]).toMatchObject({ status: "modified", additions: 1, deletions: 0 });
    expect(by["staged.txt"]!.status).toBe("added");
    expect(by["new.txt"]).toMatchObject({ status: "added", additions: 2 });
    expect(r.patch).toContain("+n2");
    expect(r.truncated).toBe(false);
    expect((await git(d, ["status", "--porcelain"])).stdout).toContain("?? new.txt");
  });
  test("works with no commits and honours ignores, whitespace and paths", async () => {
    const d = await repo(false);
    writeFileSync(join(d, ".gitignore"), "skip.txt\n");
    writeFileSync(join(d, "skip.txt"), "x");
    writeFileSync(join(d, "a b.txt"), "x\n");
    const r = await diff(d, { kind: "uncommitted" });
    expect(r.files.map((f) => f.path).sort()).toEqual([".gitignore", "a b.txt"]);
    expect((await diff(d, { kind: "uncommitted" }, { paths: ["a b.txt"] })).files).toHaveLength(1);
    const e = await repo();
    writeFileSync(join(e, "a.txt"), "one  \n");
    expect((await diff(e, { kind: "uncommitted" })).files).toHaveLength(1);
    expect((await diff(e, { kind: "uncommitted" }, { ignoreWhitespace: true })).patch).not.toContain("+one");
  });
  test("renames, deletes, binary, commit and range", async () => {
    const d = await repo();
    writeFileSync(join(d, "big.txt"), Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n");
    writeFileSync(join(d, "bin.dat"), new Uint8Array([0, 1, 2, 0, 255]));
    await gitOk(d, ["add", "."]); await gitOk(d, ["commit", "-q", "-m", "two"], { env: ID });
    const two = (await gitOk(d, ["rev-parse", "HEAD"])).trim();
    await gitOk(d, ["mv", "big.txt", "renamed.txt"]);
    await gitOk(d, ["rm", "-q", "a.txt"]);
    writeFileSync(join(d, "bin.dat"), new Uint8Array([9, 0, 9, 0]));
    await gitOk(d, ["add", "-A"]); await gitOk(d, ["commit", "-q", "-m", "three"], { env: ID });
    const c = await diff(d, { kind: "commit", sha: (await gitOk(d, ["rev-parse", "HEAD"])).trim() });
    const by = Object.fromEntries(c.files.map((f) => [f.path, f]));
    expect(by["renamed.txt"]).toMatchObject({ status: "renamed", oldPath: "big.txt" });
    expect(by["a.txt"]!.status).toBe("deleted");
    expect(by["bin.dat"]!.binary).toBe(true);
    const root = await diff(d, { kind: "commit", sha: (await gitOk(d, ["rev-list", "--max-parents=0", "HEAD"])).trim() });
    expect(root.files.map((f) => f.path)).toEqual(["a.txt"]);
    const rg = await diff(d, { kind: "range", from: two, to: "HEAD" });
    expect(rg.files).toHaveLength(3);
  });
  test("branch diff covers commits plus uncommitted work; patch is capped", async () => {
    const d = await repo();
    await gitOk(d, ["checkout", "-q", "-b", "feat"]);
    writeFileSync(join(d, "f.txt"), "f\n");
    await gitOk(d, ["add", "."]); await gitOk(d, ["commit", "-q", "-m", "f"], { env: ID });
    writeFileSync(join(d, "wip.txt"), "w\n");
    const r = await diff(d, { kind: "branch" });
    expect(r.files.map((f) => f.path).sort()).toEqual(["f.txt", "wip.txt"]);
    writeFileSync(join(d, "huge.txt"), "x".repeat(300) + "\n".repeat(0) + ("y".repeat(99) + "\n").repeat(6000));
    const big = await diff(d, { kind: "branch" });
    expect(big.truncated).toBe(true);
    expect(big.patch.length).toBeLessThanOrEqual(400 * 1024);
    expect(big.files.find((f) => f.path === "huge.txt")!.additions).toBe(6000);
  });
});

describe("commit and push", () => {
  test("commits all or selected paths, runs hooks, refuses empty/conflict/merge", async () => {
    const d = await repo();
    await gitOk(d, ["config", "user.name", "U"]); await gitOk(d, ["config", "user.email", "u@e.x"]);
    await expect(commit(d, { message: "x" })).rejects.toThrow("nothing to commit");
    writeFileSync(join(d, "a.txt"), "changed\n"); writeFileSync(join(d, "b.txt"), "b\n");
    await expect(commit(d, { message: "  " })).rejects.toThrow("empty");
    const r = await commit(d, { message: "only b\n\nbody -n --amend", paths: ["b.txt"] });
    expect(r.subject).toBe("only b");
    expect((await gitOk(d, ["show", "--name-only", "--format=%B", "HEAD"]))).toContain("body -n --amend");
    expect(await isDirty(d)).toBe(true);
    await commit(d, { message: "rest" });
    expect(await isDirty(d)).toBe(false);
    // failing hook blocks the commit
    writeFileSync(join(d, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho nope >&2\nexit 1\n"); chmodSync(join(d, ".git", "hooks", "pre-commit"), 0o755);
    writeFileSync(join(d, "c.txt"), "c");
    await expect(commit(d, { message: "hooked" })).rejects.toThrow("nope");
    rmSync(join(d, ".git", "hooks", "pre-commit"));
    // merge in progress
    writeFileSync(join(d, ".git", "MERGE_HEAD"), (await gitOk(d, ["rev-parse", "HEAD"])).trim() + "\n");
    await expect(commit(d, { message: "m" })).rejects.toThrow("merge is in progress");
  });
  test("first commit in an empty repo, with paths", async () => {
    const d = await repo(false);
    await gitOk(d, ["config", "user.name", "U"]); await gitOk(d, ["config", "user.email", "u@e.x"]);
    writeFileSync(join(d, "x.txt"), "x"); writeFileSync(join(d, "y.txt"), "y");
    await commit(d, { message: "first", paths: ["x.txt"] });
    expect((await gitOk(d, ["ls-tree", "-r", "--name-only", "HEAD"])).trim()).toBe("x.txt");
  });
  test("push never forces, refuses detached, needs upstream", async () => {
    const d = await repo();
    const remote = mk();
    await gitOk(remote, ["init", "-q", "--bare", "-b", "main"]);
    await gitOk(d, ["remote", "add", "origin", remote]);
    await expect(push(d)).rejects.toThrow("no upstream");
    expect(await push(d, { setUpstream: true })).toEqual({ remote: "origin", branch: "main" });
    expect(await aheadBehind(d)).toEqual({ ahead: 0, behind: 0 });
    // diverge: amend locally, a normal push must be rejected even if config tries to force
    await gitOk(d, ["config", "remote.origin.push", "+refs/heads/main:refs/heads/main"]);
    await gitOk(d, ["commit", "-q", "--amend", "-m", "rewritten"], { env: ID });
    await expect(push(d)).rejects.toThrow("push failed");
    await gitOk(d, ["checkout", "-q", "--detach"]);
    await expect(push(d)).rejects.toThrow("detached");
  });
  test("suggestCommitMessage", () => {
    expect(suggestCommitMessage([])).toBe("Update files");
    expect(suggestCommitMessage([{ path: "src/a.ts", status: "added" }])).toBe("Add a.ts");
    expect(suggestCommitMessage([{ path: "a.ts" }, { path: "b/c.ts", status: "deleted" }])).toBe("Update a.ts, c.ts");
    expect(suggestCommitMessage(["a", "b", "c", "d"].map((n) => ({ path: `src/${n}.ts` })))).toBe("Update 4 files in src");
  });
});

describe("checkpoints", () => {
  test("save leaves index/HEAD/branches/stash alone, works without user.name, and restore round-trips", async () => {
    const d = await repo();
    expect((await git(d, ["config", "user.name"])).code).not.toBe(0);
    writeFileSync(join(d, "a.txt"), "edited\n");           // unstaged
    writeFileSync(join(d, "s.txt"), "staged\n");
    await gitOk(d, ["add", "s.txt"]);
    writeFileSync(join(d, "u.txt"), "untracked\n");
    const before = await guard(d);
    const sha = (await cp.save(d, "sess1", "t1"))!;
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await guard(d)).toBe(before);
    expect((await cp.list(d, "sess1")).map((c) => c.label)).toEqual(["t1"]);
    expect((await gitOk(d, ["log", "-1", "--format=%an <%ae>", sha])).trim()).toBe("Roots <roots@localhost>");

    // mutate: edit, delete, create
    writeFileSync(join(d, "a.txt"), "later\n"); rmSync(join(d, "u.txt")); writeFileSync(join(d, "after.txt"), "new\n");
    const pv = await cp.preview(d, sha);
    expect(Object.fromEntries(pv.map((p) => [p.path, p.action]))).toEqual({ "a.txt": "modify", "u.txt": "create", "after.txt": "delete" });
    const gBefore = await guard(d);
    const r = await cp.restore(d, sha);
    expect(await guard(d)).toBe(gBefore);
    expect(readFileSync(join(d, "a.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(d, "u.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(d, "after.txt"))).toBe(false);
    expect(r.skipped).toEqual([]);

    // undo the restore
    await cp.restore(d, r.safety);
    expect(readFileSync(join(d, "a.txt"), "utf8")).toBe("later\n");
    expect(existsSync(join(d, "u.txt"))).toBe(false);
    expect(readFileSync(join(d, "after.txt"), "utf8")).toBe("new\n");
  });
  test("ignored files survive; non-repo gives undefined; remove deletes refs", async () => {
    const d = await repo();
    writeFileSync(join(d, ".gitignore"), "node_modules/\n*.log\n");
    await gitOk(d, ["add", "."]); await gitOk(d, ["commit", "-q", "-m", "ig"], { env: ID });
    mkdirSync(join(d, "node_modules")); writeFileSync(join(d, "node_modules", "x.js"), "1"); writeFileSync(join(d, "run.log"), "log");
    const sha = (await cp.save(d, "s", "one"))!;
    expect((await gitOk(d, ["ls-tree", "-r", "--name-only", sha])).includes("node_modules")).toBe(false);
    writeFileSync(join(d, "run.log"), "log2"); writeFileSync(join(d, "tmp.txt"), "t");
    await cp.restore(d, sha);
    expect(readFileSync(join(d, "run.log"), "utf8")).toBe("log2");
    expect(existsSync(join(d, "node_modules", "x.js"))).toBe(true);
    expect(existsSync(join(d, "tmp.txt"))).toBe(false);
    expect(await cp.save(mk(), "s", "one")).toBeUndefined();
    await cp.save(d, "s", "two");
    expect(await cp.remove(d, "s")).toBe(2);
    expect(await cp.list(d, "s")).toEqual([]);
    expect(await cp.list(d, "_safety")).toHaveLength(1);
  });
  test("subfolder cwd snapshots the whole repo; restore works from there", async () => {
    const d = await repo();
    mkdirSync(join(d, "sub", "deep"), { recursive: true });
    writeFileSync(join(d, "sub", "deep", "f.txt"), "f");
    const sha = (await cp.save(join(d, "sub"), "s", "x"))!;
    expect((await gitOk(d, ["ls-tree", "-r", "--name-only", sha])).split("\n")).toContain("sub/deep/f.txt");
    expect((await gitOk(d, ["ls-tree", "-r", "--name-only", sha])).split("\n")).toContain("a.txt");
    writeFileSync(join(d, "a.txt"), "changed"); rmSync(join(d, "sub"), { recursive: true });
    await cp.restore(join(d, "sub", ".."), sha);
    expect(readFileSync(join(d, "a.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(d, "sub", "deep", "f.txt"), "utf8")).toBe("f");
  });
  test("odd file names, exec bit, empty-dir cleanup", async () => {
    const d = await repo();
    const names = ["with space.txt", "new\nline.txt", "ünï-çödé.txt", "-dash.txt", "q'uote\".txt"];
    for (const n of names) writeFileSync(join(d, n), n);
    writeFileSync(join(d, "run.sh"), "#!/bin/sh\n"); chmodSync(join(d, "run.sh"), 0o755);
    mkdirSync(join(d, "dir")); writeFileSync(join(d, "dir", "k"), "k");
    const sha = (await cp.save(d, "s", "odd"))!;
    for (const n of names) rmSync(join(d, n));
    rmSync(join(d, "run.sh")); rmSync(join(d, "dir"), { recursive: true });
    writeFileSync(join(d, "newdir-file"), "z"); mkdirSync(join(d, "made")); writeFileSync(join(d, "made", "z"), "z");
    await cp.restore(d, sha);
    for (const n of names) expect(readFileSync(join(d, n), "utf8")).toBe(n);
    expect(statSync(join(d, "run.sh")).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(d, "dir", "k"), "utf8")).toBe("k");
    expect(existsSync(join(d, "made"))).toBe(false);
  });
  test("symlinks are restored as links and never written through", async () => {
    const d = await repo();
    const outside = mk();
    writeFileSync(join(outside, "secret"), "keep");
    symlinkSync("a.txt", join(d, "link"));
    symlinkSync("../../etc/passwd", join(d, "escape"));
    mkdirSync(join(d, "real")); writeFileSync(join(d, "real", "f"), "f");
    const sha = (await cp.save(d, "s", "l"))!;
    // replace dir `real` with a symlink to outside; replace `link` with a file
    rmSync(join(d, "real"), { recursive: true }); symlinkSync(outside, join(d, "real"));
    rmSync(join(d, "link")); writeFileSync(join(d, "link"), "plain");
    rmSync(join(d, "escape"));
    const r = await cp.restore(d, sha);
    expect(readlinkSync(join(d, "link"))).toBe("a.txt");
    expect(readlinkSync(join(d, "escape"))).toBe("../../etc/passwd");
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("keep");
    expect(existsSync(join(outside, "f"))).toBe(false);          // nothing written through `real`
    expect(r.skipped).toEqual([]);
    expect(lstatSync(join(d, "real")).isDirectory()).toBe(true);   // the link itself was replaced
    expect(readFileSync(join(d, "real", "f"), "utf8")).toBe("f");
  });
  test("files over 20 MB are skipped by save and left alone by restore", async () => {
    const d = await repo();
    writeFileSync(join(d, "big.bin"), new Uint8Array(21 * 1024 * 1024).fill(1));
    writeFileSync(join(d, "small.txt"), "s");
    const res = (await cp.saveDetailed(d, "s", "b"))!;
    expect(res.skipped).toEqual(["big.bin"]);
    expect((await gitOk(d, ["ls-tree", "-r", "--name-only", res.sha])).includes("big.bin")).toBe(false);
    writeFileSync(join(d, "small.txt"), "changed");
    await cp.restore(d, res.sha);
    expect(readFileSync(join(d, "small.txt"), "utf8")).toBe("s");
    expect(statSync(join(d, "big.bin")).size).toBe(21 * 1024 * 1024);
  });
  test("refuses restore during a merge; bad names rejected; diffBetween", async () => {
    const d = await repo();
    const a = (await cp.save(d, "s", "a"))!;
    writeFileSync(join(d, "x.txt"), "x\n");
    const b = (await cp.save(d, "s", "b"))!;
    expect((await cp.diffBetween(d, a, b)).files.map((f) => f.path)).toEqual(["x.txt"]);
    await expect(cp.save(d, "../evil", "a")).rejects.toThrow();
    await expect(cp.save(d, "s", "-x")).rejects.toThrow('must not start with "-"');
    await expect(cp.restore(d, "HEAD")).rejects.toThrow("not a checkpoint sha");
    writeFileSync(join(d, ".git", "MERGE_HEAD"), (await gitOk(d, ["rev-parse", "HEAD"])).trim() + "\n");
    await expect(cp.restore(d, a)).rejects.toThrow("merge is in progress");
  });
  test("linked worktrees snapshot and restore their own tree", async () => {
    const d = await repo();
    const wt = join(mk(), "wt");
    await gitOk(d, ["worktree", "add", "-q", "-b", "side", "--", wt]);
    writeFileSync(join(wt, "w.txt"), "w");
    const sha = (await cp.save(wt, "s", "w"))!;
    expect((await gitOk(d, ["ls-tree", "-r", "--name-only", sha])).split("\n")).toContain("w.txt");
    rmSync(join(wt, "w.txt")); writeFileSync(join(wt, "a.txt"), "changed");
    await cp.restore(wt, sha);
    expect(readFileSync(join(wt, "w.txt"), "utf8")).toBe("w");
    expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(d, "w.txt"))).toBe(false);
  });
});
