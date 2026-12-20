import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { assertBranchName, assertSafeArg, git, gitOk, requireRoot, resolveCommit } from "./git.ts";

export interface WorktreeInfo { path: string; head: string; branch?: string; detached: boolean; main: boolean; managed: boolean }

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").replace(/\.{2,}/g, ".").slice(0, 48);

/** <dataDir>/worktrees/<repo-name>-<6 hex of repo path hash> */
function groupDir(root: string, dataDir: string): string {
  const hash = createHash("sha1").update(real(root)).digest("hex").slice(0, 6);
  return join(dataDir, "worktrees", `${slugify(basename(root)) || "repo"}-${hash}`);
}

const branchExists = async (root: string, b: string) => (await git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${b}`])).code === 0;

/** Add a worktree: new branch roots/<slug> from `base` (default HEAD), or check out an existing `branch`. */
export async function create(o: { repo: string; dataDir: string; name?: string; branch?: string; base?: string }): Promise<{ path: string; branch: string; baseRef: string }> {
  const root = await requireRoot(o.repo);
  if ((await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).code !== 0) throw new Error("the repository has no commits yet; make a first commit before creating a worktree");
  const existing = o.branch ? await assertBranchName(root, o.branch) : undefined;
  if (existing && !(await branchExists(root, existing))) throw new Error(`branch "${existing}" does not exist`);
  const baseRef = await resolveCommit(root, existing ? `refs/heads/${existing}` : (o.base ?? "HEAD"));
  const group = groupDir(root, o.dataDir);
  const stem = slugify(o.name ?? existing ?? "") || `session-${createHash("sha1").update(String(Math.random())).digest("hex").slice(0, 6)}`;
  let slug = stem;
  for (let n = 2; existsSync(join(group, slug)) || (!existing && await branchExists(root, `roots/${slug}`)); n++) slug = `${stem}-${n}`;
  const branch = existing ?? `roots/${slug}`;
  if (!existing) await assertBranchName(root, branch);
  mkdirSync(group, { recursive: true, mode: 0o700 });
  const path = join(group, slug);
  const args = existing ? ["worktree", "add", "--", path, existing] : ["worktree", "add", "-b", branch, "--", path, baseRef];
  await gitOk(root, args, { timeoutMs: 300_000 });
  return { path, branch, baseRef };
}

/** All worktrees of the repo; `managed` marks those under <dataDir>/worktrees when dataDir is given. */
export async function list(repo: string, dataDir?: string): Promise<WorktreeInfo[]> {
  const root = await requireRoot(repo);
  const out = await gitOk(root, ["worktree", "list", "--porcelain", "-z"]);
  const managedRoot = dataDir ? real(join(dataDir, "worktrees")) : undefined;
  const res: WorktreeInfo[] = [];
  let cur: Partial<WorktreeInfo> | undefined;
  const flush = () => {
    if (cur?.path) {
      const inside = managedRoot ? !relative(managedRoot, real(cur.path)).startsWith("..") && !isAbsolute(relative(managedRoot, real(cur.path))) : false;
      res.push({ path: cur.path, head: cur.head ?? "", branch: cur.branch, detached: !cur.branch, main: res.length === 0, managed: inside });
    }
    cur = undefined;
  };
  for (const f of out.split("\0")) {
    if (f === "") { flush(); continue; }
    cur ??= {};
    if (f.startsWith("worktree ")) cur.path = f.slice(9);
    else if (f.startsWith("HEAD ")) cur.head = f.slice(5);
    else if (f.startsWith("branch ")) cur.branch = f.slice(7).replace(/^refs\/heads\//, "");
  }
  flush();
  return res;
}

/** Remove a Roots-managed worktree. Refuses to lose work unless `force`. */
export async function remove(o: { path: string; repo: string; dataDir: string; deleteBranch?: boolean; force?: boolean }): Promise<{ removed: true; branchDeleted: boolean }> {
  const root = await requireRoot(o.repo);
  assertSafeArg(o.path, "path");
  const base = real(join(o.dataDir, "worktrees"));
  const target = real(o.path);
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`refusing to remove ${o.path}: it is not inside ${base}`);
  const wt = (await list(root, o.dataDir)).find((w) => real(w.path) === target);
  if (!wt || wt.main) throw new Error(`${o.path} is not a worktree of ${root}`);
  if (!o.force) {
    if ((await gitOk(wt.path, ["status", "--porcelain", "-z"])).length) throw new Error("the worktree has uncommitted changes; commit or discard them, or remove with force");
    const ex = wt.branch ? [`--exclude=${wt.branch}`] : [];
    const lost = (await gitOk(root, ["rev-list", "--count", wt.head, "--not", ...ex, "--branches", "--remotes", "--tags"])).trim();
    if (lost !== "0") throw new Error(`the worktree has ${lost} commit(s) that exist nowhere else; merge or push them, or remove with force`);
  }
  await gitOk(root, ["worktree", "remove", ...(o.force ? ["--force", "--force"] : []), "--", wt.path]);
  let branchDeleted = false;
  if (o.deleteBranch && wt.branch?.startsWith("roots/")) {
    await gitOk(root, ["branch", "-D", "--", wt.branch]);
    branchDeleted = true;
  }
  return { removed: true, branchDeleted };
}
