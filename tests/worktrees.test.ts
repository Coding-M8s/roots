import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitOk } from "../src/core/git.ts";
import * as wt from "../src/core/worktrees.ts";

const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "roots-wt-home-")); dirs.push(home);
  for (const k of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) saved[k] = process.env[k];
  process.env.HOME = home; process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig"); process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const ID = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
const mk = () => { const d = mkdtempSync(join(tmpdir(), "roots-wt-")); dirs.push(d); return d; };
async function repo() {
  const d = mk();
  await gitOk(d, ["init", "-q", "-b", "main"]);
  writeFileSync(join(d, "a.txt"), "one\n");
  await gitOk(d, ["add", "."]); await gitOk(d, ["commit", "-q", "-m", "init"], { env: ID });
  return d;
}

describe("worktrees", () => {
  test("create makes roots/<slug> from HEAD, unique on clash, path layout", async () => {
    const d = await repo(); const data = mk();
    const head = (await gitOk(d, ["rev-parse", "HEAD"])).trim();
    const a = await wt.create({ repo: d, dataDir: data, name: "Fix Login!" });
    expect(a.branch).toBe("roots/fix-login");
    expect(a.baseRef).toBe(head);
    expect(a.path).toMatch(/worktrees\/[^/]+-[0-9a-f]{6}\/fix-login$/);
    expect(a.path.startsWith(join(data, "worktrees"))).toBe(true);
    expect(existsSync(join(a.path, "a.txt"))).toBe(true);
    const b = await wt.create({ repo: d, dataDir: data, name: "Fix Login!" });
    expect(b.branch).toBe("roots/fix-login-2");
    expect(b.path).not.toBe(a.path);
    const l = await wt.list(d, data);
    expect(l).toHaveLength(3);
    expect(l[0]).toMatchObject({ main: true, managed: false, branch: "main" });
    expect(l.filter((w) => w.managed).map((w) => w.branch).sort()).toEqual(["roots/fix-login", "roots/fix-login-2"]);
  });
  test("base and existing branch; bad input rejected", async () => {
    const d = await repo(); const data = mk();
    await gitOk(d, ["branch", "topic"]);
    const t = await wt.create({ repo: d, dataDir: data, branch: "topic" });
    expect(t.branch).toBe("topic");
    expect((await gitOk(t.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("topic");
    writeFileSync(join(d, "b.txt"), "b"); await gitOk(d, ["add", "."]); await gitOk(d, ["commit", "-q", "-m", "two"], { env: ID });
    const prev = await wt.create({ repo: d, dataDir: data, name: "old", base: "HEAD~1" });
    expect(existsSync(join(prev.path, "b.txt"))).toBe(false);
    await expect(wt.create({ repo: d, dataDir: data, branch: "missing" })).rejects.toThrow("does not exist");
    await expect(wt.create({ repo: d, dataDir: data, branch: "-x" })).rejects.toThrow('must not start with "-"');
    await expect(wt.create({ repo: d, dataDir: data, base: "--orphan" })).rejects.toThrow('must not start with "-"');
    await expect(wt.create({ repo: d, dataDir: data, base: "nope" })).rejects.toThrow("unknown revision");
  });
  test("remove refuses dirty trees and lone commits unless forced; only inside dataDir; branch rules", async () => {
    const d = await repo(); const data = mk();
    const a = await wt.create({ repo: d, dataDir: data, name: "w1" });
    await expect(wt.remove({ path: d, repo: d, dataDir: data })).rejects.toThrow("not inside");
    await expect(wt.remove({ path: join(data, "worktrees", ".."), repo: d, dataDir: data })).rejects.toThrow("not inside");
    writeFileSync(join(a.path, "dirty.txt"), "x");
    await expect(wt.remove({ path: a.path, repo: d, dataDir: data })).rejects.toThrow("uncommitted");
    await gitOk(a.path, ["add", "."]); await gitOk(a.path, ["commit", "-q", "-m", "work"], { env: ID });
    await expect(wt.remove({ path: a.path, repo: d, dataDir: data })).rejects.toThrow("exist nowhere else");
    // merge it into main, then removal and branch deletion are allowed
    await gitOk(d, ["merge", "-q", "--ff-only", a.branch]);
    expect(await wt.remove({ path: a.path, repo: d, dataDir: data, deleteBranch: true })).toEqual({ removed: true, branchDeleted: true });
    expect(existsSync(a.path)).toBe(false);
    expect((await git(d, ["show-ref", "--verify", "--quiet", `refs/heads/${a.branch}`])).code).not.toBe(0);
    // force discards, but never deletes a non-roots branch
    await gitOk(d, ["branch", "keepme"]);
    const k = await wt.create({ repo: d, dataDir: data, branch: "keepme" });
    writeFileSync(join(k.path, "z"), "z");
    expect(await wt.remove({ path: k.path, repo: d, dataDir: data, deleteBranch: true, force: true })).toEqual({ removed: true, branchDeleted: false });
    expect((await git(d, ["show-ref", "--verify", "--quiet", "refs/heads/keepme"])).code).toBe(0);
    const f = await wt.create({ repo: d, dataDir: data, name: "w2" });
    writeFileSync(join(f.path, "n"), "n"); await gitOk(f.path, ["add", "."]); await gitOk(f.path, ["commit", "-q", "-m", "n"], { env: ID });
    expect((await wt.remove({ path: f.path, repo: d, dataDir: data, deleteBranch: true, force: true })).branchDeleted).toBe(true);
  });
});
