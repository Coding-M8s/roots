import { lstatSync, mkdirSync, readdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { assertSafeArg, diffRange, git, gitBytes, gitOk, operationInProgress, requireRoot, withTempIndex, type DiffOpts, type DiffResult } from "./git.ts";

/** Untracked files above this size are left out of snapshots (and never touched by restore). */
export const MAX_UNTRACKED_BYTES = 20 * 1024 * 1024;
export const SAFETY_SESSION = "_safety";

// Fixed identity so snapshots work without user.name/email; no hooks, no signing.
const IDENT = {
  GIT_AUTHOR_NAME: "Roots", GIT_AUTHOR_EMAIL: "roots@localhost",
  GIT_COMMITTER_NAME: "Roots", GIT_COMMITTER_EMAIL: "roots@localhost",
};
const QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

export interface Checkpoint { label: string; sha: string; ref: string; ts: number }
export interface SaveResult { sha: string; skipped: string[] }
export interface PreviewFile { path: string; action: "create" | "modify" | "delete" }
export interface RestoreResult { safety: string; changed: number; skipped: string[] }

function name(v: string, what: string): string {
  assertSafeArg(v, what);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(v) || v.includes("..") || v.endsWith(".lock") || v.endsWith(".")) {
    throw new Error(`${what} "${v}" may only use letters, digits, ".", "_" and "-"`);
  }
  return v;
}

async function bigUntracked(root: string): Promise<string[]> {
  const out = await gitOk(root, ["ls-files", "-o", "--exclude-standard", "-z"]);
  const big: string[] = [];
  for (const p of out.split("\0")) {
    if (!p) continue;
    try { const s = lstatSync(join(root, p)); if (s.isFile() && s.size > MAX_UNTRACKED_BYTES) big.push(p); } catch {}
  }
  return big;
}

/** Tree of the current working tree (ignored and oversized untracked files left out). */
async function workingTree(root: string): Promise<{ tree: string; skipped: string[] }> {
  const skipped = await bigUntracked(root);
  const tree = await withTempIndex(root, async (env) => (await gitOk(root, ["write-tree"], { env })).trim(), skipped);
  return { tree, skipped };
}

/** Snapshot the working tree to refs/roots/<sessionId>/<label>. Never touches index, HEAD, branches or stash. */
export async function saveDetailed(cwd: string, sessionId: string, label: string): Promise<SaveResult | undefined> {
  name(sessionId, "session id"); name(label, "label");
  let root: string;
  try { root = await requireRoot(cwd); } catch { return undefined; }
  const { tree, skipped } = await workingTree(root);
  const head = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const msg = `roots checkpoint ${sessionId}/${label}` + (skipped.length ? `\n\nskipped (over 20 MB): ${skipped.join(", ")}` : "") + "\n";
  const sha = (await gitOk(root, [...QUIET, "commit-tree", tree, ...(head.code === 0 ? ["-p", head.stdout.trim()] : [])], { env: IDENT, input: msg })).trim();
  await gitOk(root, [...QUIET, "update-ref", `refs/roots/${sessionId}/${label}`, sha]);
  return { sha, skipped };
}

export async function save(cwd: string, sessionId: string, label: string): Promise<string | undefined> {
  return (await saveDetailed(cwd, sessionId, label))?.sha;
}

/** Oldest first. */
export async function list(cwd: string, sessionId: string): Promise<Checkpoint[]> {
  name(sessionId, "session id");
  const root = await requireRoot(cwd);
  const prefix = `refs/roots/${sessionId}/`;
  const out = await gitOk(root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(creatordate:unix)", prefix]);
  return out.split("\n").filter(Boolean).map((l) => {
    const [ref = "", sha = "", ts = "0"] = l.split("\0");
    return { ref, sha, label: ref.slice(prefix.length), ts: Number(ts) * 1000 };
  }).sort((a, b) => a.ts - b.ts || a.ref.localeCompare(b.ref));
}

export function diffBetween(cwd: string, fromSha: string, toSha: string, opts?: DiffOpts): Promise<DiffResult> {
  return diffRange(cwd, fromSha, toSha, opts);
}

/** Delete every checkpoint ref of a session; returns how many. */
export async function remove(cwd: string, sessionId: string): Promise<number> {
  const root = await requireRoot(cwd);
  const refs = await list(root, sessionId);
  if (!refs.length) return 0;
  await gitOk(root, ["update-ref", "--stdin"], { input: refs.map((r) => `delete ${r.ref}\n`).join("") });
  return refs.length;
}

async function checkpointTree(root: string, sha: string): Promise<string> {
  if (!/^[0-9a-f]{4,64}$/i.test(sha)) throw new Error(`"${sha}" is not a checkpoint sha`);
  const r = await git(root, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
  if (r.code !== 0) throw new Error(`checkpoint ${sha.slice(0, 8)} not found`);
  return r.stdout.trim();
}

interface Change { action: "create" | "modify" | "delete"; path: string; mode: string; blob: string }

async function changes(root: string, from: string, to: string): Promise<Change[]> {
  const out = await gitOk(root, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", from, to]);
  const t = out.split("\0");
  const res: Change[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(t[i]!);
    if (!m) continue;
    const s = m[5]!;
    res.push({ path: t[i + 1]!, mode: m[2]!, blob: m[4]!, action: s === "A" ? "create" : s === "D" ? "delete" : "modify" });
  }
  return res;
}

/** Files a restore to `sha` would change. */
export async function preview(cwd: string, sha: string): Promise<PreviewFile[]> {
  const root = await requireRoot(cwd);
  const target = await checkpointTree(root, sha);
  const { tree } = await workingTree(root);
  return (await changes(root, tree, target)).map(({ path, action }) => ({ path, action }));
}

/** Absolute path for `rel` inside root, or undefined when a parent is a symlink / non-directory or the path escapes. */
function safePath(root: string, rel: string): string | undefined {
  if (!rel || rel.includes("\0") || rel.split("/").some((p) => p === ".." || p === "")) return undefined;
  let cur = root;
  const parts = rel.split("/");
  for (const part of parts.slice(0, -1)) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { return join(root, rel); } // rest does not exist yet
    if (!st.isDirectory()) return undefined; // symlink or file in the way: never write through it
  }
  return join(root, rel);
}

function pruneEmptyDirs(root: string, file: string) {
  for (let d = dirname(file); d !== root && relative(root, d) && !relative(root, d).startsWith(".."); d = dirname(d)) {
    try { if (readdirSync(d).length) return; rmdirSync(d); } catch { return; }
  }
}

/**
 * Make tracked + untracked (non-ignored) files match the snapshot exactly. HEAD, index, branches, stash,
 * ignored files and files `save` skipped are left alone. Takes a safety snapshot first (returned as `safety`).
 */
export async function restore(cwd: string, sha: string, o: { sessionId?: string } = {}): Promise<RestoreResult> {
  const root = await requireRoot(cwd);
  const op = await operationInProgress(root);
  if (op) throw new Error(`a ${op} is in progress; finish or abort it before restoring`);
  const target = await checkpointTree(root, sha);
  const safety = await saveDetailed(root, o.sessionId ?? SAFETY_SESSION, `before-restore-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  if (!safety) throw new Error("cannot snapshot: not a git repository");
  const cur = (await gitOk(root, ["rev-parse", `${safety.sha}^{tree}`])).trim();
  const list_ = await changes(root, cur, target);
  const skipped: string[] = [];
  let changed = 0;
  // Deletes first so a file can become a directory (and the reverse).
  for (const c of list_.filter((c) => c.action === "delete")) {
    const abs = safePath(root, c.path);
    if (!abs) { skipped.push(c.path); continue; }
    try { unlinkSync(abs); pruneEmptyDirs(root, abs); changed++; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") skipped.push(c.path); }
  }
  for (const c of list_.filter((c) => c.action !== "delete")) {
    if (c.mode === "160000") { skipped.push(c.path); continue; } // submodule pointer
    const abs = safePath(root, c.path);
    if (!abs) { skipped.push(c.path); continue; }
    try {
      const data = await gitBytes(root, ["cat-file", "blob", c.blob]);
      if (data.code !== 0) throw new Error("blob missing");
      try {
        const st = lstatSync(abs);
        if (st.isDirectory()) rmdirSync(abs); else unlinkSync(abs); // replace symlinks themselves, never follow them
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      mkdirSync(dirname(abs), { recursive: true });
      if (c.mode === "120000") symlinkSync(Buffer.from(data.stdout).toString(), abs);
      else writeFileSync(abs, data.stdout, { mode: c.mode === "100755" ? 0o777 : 0o666, flag: "wx" });
      changed++;
    } catch { skipped.push(c.path); }
  }
  return { safety: safety.sha, changed, skipped };
}

