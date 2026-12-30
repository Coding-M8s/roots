import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MAX = 4000;

async function run(cwd: string, args: string[]): Promise<string> {
  try {
    const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? out.trim() : "";
  } catch {
    return "";
  }
}

/** `git status --short` + `git diff --stat`, capped. Empty string for non-repos. */
export async function gitSummary(cwd: string): Promise<string> {
  const [status, diff] = await Promise.all([run(cwd, ["status", "--short"]), run(cwd, ["diff", "--stat"])]);
  const text = [status && `git status --short:\n${status}`, diff && `git diff --stat:\n${diff}`].filter(Boolean).join("\n\n");
  return text.length > MAX ? text.slice(0, MAX) + "\n… (truncated)" : text;
}

// ---------- process layer ----------

export interface GitOpts {
  /** Written to stdin (messages go here, never argv). */
  input?: string | Uint8Array;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Stop reading and kill git once stdout passes this many bytes. */
  maxBytes?: number;
}
export interface GitResult { code: number; stdout: string; stderr: string; truncated?: boolean }
export interface GitBytes { code: number; stdout: Uint8Array; stderr: string; truncated: boolean }

const DEFAULT_TIMEOUT = 60_000;

function gitEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  // Ambient repo selection (e.g. when launched from a hook) must never leak into our calls.
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  return { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...extra };
}

async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<{ data: Uint8Array; over: boolean }> {
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      n += value.length;
      if (n > max) return { data: new Uint8Array(Buffer.concat(chunks).subarray(0, max)), over: true };
    }
  } finally {
    reader.releaseLock();
  }
  return { data: new Uint8Array(Buffer.concat(chunks)), over: false };
}

/** Run git with an argv array. Throws only when git cannot run or times out; non-zero exits are returned. */
export async function gitBytes(cwd: string, args: string[], opts: GitOpts = {}): Promise<GitBytes> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(["git", ...args], {
      cwd, env: gitEnv(opts.env), stdout: "pipe", stderr: "pipe",
      stdin: opts.input === undefined ? "ignore" : Buffer.from(opts.input),
    });
  } catch (e) {
    throw new Error(`cannot run git in ${cwd}: ${(e as Error).message}. Is git installed and the folder present?`);
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.kill(); }, timeout);
  try {
    const max = opts.maxBytes ?? Number.MAX_SAFE_INTEGER;
    const [out, err] = await Promise.all([
      readCapped(p.stdout as ReadableStream<Uint8Array>, max),
      readCapped(p.stderr as ReadableStream<Uint8Array>, 256 * 1024),
    ]);
    if (out.over) p.kill();
    const code = await p.exited;
    if (timedOut) throw new Error(`git ${args[0]} timed out after ${Math.round(timeout / 1000)}s`);
    return { code, stdout: out.data, stderr: new TextDecoder().decode(err.data), truncated: out.over };
  } finally {
    clearTimeout(timer);
  }
}

export async function git(cwd: string, args: string[], opts: GitOpts = {}): Promise<GitResult> {
  const r = await gitBytes(cwd, args, opts);
  return { code: r.code, stdout: new TextDecoder().decode(r.stdout), stderr: r.stderr, ...(r.truncated ? { truncated: true } : {}) };
}

const brief = (s: string) => s.trim().split("\n").filter(Boolean).slice(-6).join("\n");

/** Like git() but throws a short, actionable Error on a non-zero exit. */
export async function gitOk(cwd: string, args: string[], opts: GitOpts = {}): Promise<string> {
  const r = await git(cwd, args, opts);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${brief(r.stderr) || brief(r.stdout) || `exit ${r.code}`}`);
  return r.stdout;
}

// ---------- input safety ----------

/** Reject empty values, NUL/newlines and anything git would parse as an option. */
export function assertSafeArg(value: string, what: string): string {
  if (typeof value !== "string" || !value) throw new Error(`${what} is empty`);
  if (value.startsWith("-")) throw new Error(`${what} "${value}" must not start with "-"`);
  if (/[\0\n\r]/.test(value)) throw new Error(`${what} contains a control character`);
  return value;
}

export async function assertBranchName(cwd: string, name: string): Promise<string> {
  assertSafeArg(name, "branch name");
  if (name.startsWith("@") || (await git(cwd, ["check-ref-format", "--branch", name])).code !== 0) {
    throw new Error(`"${name}" is not a valid branch name`);
  }
  return name;
}

/** Resolve a user-supplied revision to a commit sha, or throw. */
export async function resolveCommit(cwd: string, ref: string): Promise<string> {
  assertSafeArg(ref, "revision");
  const r = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (r.code !== 0) throw new Error(`unknown revision "${ref}"`);
  return r.stdout.trim();
}

// ---------- repo queries ----------

export async function isRepo(cwd: string): Promise<boolean> {
  try { return (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).stdout.trim() === "true"; } catch { return false; }
}

/** Top level of the working tree (a linked worktree reports its own root). Undefined outside a repo. */
export async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  } catch { return undefined; }
}

export async function requireRoot(cwd: string): Promise<string> {
  const root = await repoRoot(cwd);
  if (!root) throw new Error(`${cwd} is not inside a git repository`);
  return root;
}

/** Current branch; undefined when detached. Works before the first commit. */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  const r = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

const hasRef = async (cwd: string, ref: string) => (await git(cwd, ["show-ref", "--verify", "--quiet", ref])).code === 0;

export async function defaultBranch(cwd: string): Promise<string> {
  const o = await git(cwd, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
  if (o.code === 0 && o.stdout.trim().startsWith("origin/")) return o.stdout.trim().slice(7);
  for (const b of ["main", "master"]) if (await hasRef(cwd, `refs/heads/${b}`) || await hasRef(cwd, `refs/remotes/origin/${b}`)) return b;
  return "main";
}

export async function isDirty(cwd: string): Promise<boolean> {
  return (await gitOk(cwd, ["status", "--porcelain", "-z"])).length > 0;
}

/** Commits ahead/behind the upstream; undefined when there is no upstream. */
export async function aheadBehind(cwd: string): Promise<{ ahead: number; behind: number } | undefined> {
  const r = await git(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
  if (r.code !== 0) return undefined;
  const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number);
  return { ahead: ahead ?? 0, behind: behind ?? 0 };
}

/** Name of a merge/rebase/cherry-pick/revert in progress, else undefined. */
export async function operationInProgress(cwd: string): Promise<string | undefined> {
  const dir = (await gitOk(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
  const marks: [string, string][] = [["MERGE_HEAD", "merge"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]];
  for (const [f, name] of marks) if (existsSync(join(dir, f))) return name;
  return undefined;
}

async function emptyTree(cwd: string): Promise<string> {
  return (await gitOk(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).trim();
}

const headSha = async (cwd: string) => {
  const r = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return r.code === 0 ? r.stdout.trim() : undefined;
};

/**
 * Run `fn` with GIT_INDEX_FILE pointing at a throwaway index that holds the whole working tree
 * (`add -A`, honours .gitignore). The user's real index is only read (to seed it for speed).
 */
export async function withTempIndex<T>(root: string, fn: (env: Record<string, string>) => Promise<T>, exclude: string[] = []): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "roots-idx-"));
  try {
    const real = resolve(root, (await gitOk(root, ["rev-parse", "--git-path", "index"])).trim());
    const idx = join(dir, "index");
    if (existsSync(real)) copyFileSync(real, idx);
    const env = { GIT_INDEX_FILE: idx };
    const spec = exclude.map((p) => `:(exclude,literal)${p}`);
    await gitOk(root, ["add", "-A", "--", ".", ...spec], { env, timeoutMs: 300_000 });
    return await fn(env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- diff ----------

export type DiffSource =
  | { kind: "uncommitted" }
  | { kind: "branch"; base?: string }
  | { kind: "commit"; sha: string }
  | { kind: "range"; from: string; to: string };
export interface DiffFile { path: string; oldPath?: string; status: "added" | "modified" | "deleted" | "renamed"; additions: number; deletions: number; binary: boolean }
export interface DiffResult {
  files: DiffFile[];
  patch: string;
  truncated: boolean;
  withoutWhitespace?: DiffResult;
}
export interface DiffOpts { ignoreWhitespace?: boolean; includeWhitespaceView?: boolean; paths?: string[] }

export const PATCH_CAP = 400 * 1024;
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "-M"];
const DIFF_CFG = ["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "core.quotepath=off"];

async function runDiff(root: string, target: string[], opts: DiffOpts, env?: Record<string, string>): Promise<DiffResult> {
  if (opts.includeWhitespaceView && !opts.ignoreWhitespace) {
    // Both patches use the same index or commit range, so new-file line numbers stay comparable.
    const compare = { ...opts, includeWhitespaceView: false };
    const [normal, withoutWhitespace] = await Promise.all([
      runDiff(root, target, compare, env),
      runDiff(root, target, { ...compare, ignoreWhitespace: true }, env),
    ]);
    return { ...normal, withoutWhitespace };
  }
  const ws = opts.ignoreWhitespace ? ["-w"] : [];
  const paths = (opts.paths ?? []).map((p) => { if (/\0/.test(p)) throw new Error("path contains NUL"); return p; });
  const tail = paths.length ? ["--", ...paths] : [];
  const base = (extra: string[]) => [...DIFF_CFG, "diff", ...DIFF_FLAGS, ...ws, ...extra, ...target, ...tail];
  const [num, ns, patch] = await Promise.all([
    gitOk(root, base(["--numstat", "-z"]), { env }),
    gitOk(root, base(["--name-status", "-z"]), { env }),
    gitBytes(root, base([]), { env, maxBytes: PATCH_CAP + 1 }),
  ]);
  if (patch.code !== 0 && !patch.truncated) throw new Error(`git diff failed: ${brief(patch.stderr)}`);
  const stats: { add: number; del: number; binary: boolean; path: string; old?: string }[] = [];
  const nt = num.split("\0");
  for (let i = 0; i < nt.length; i++) {
    const t = nt[i];
    if (!t) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(t);
    if (!m) continue;
    const binary = m[1] === "-";
    if (m[3] === "") { stats.push({ add: 0, del: 0, binary, path: nt[i + 2] ?? "", old: nt[i + 1] }); i += 2; }
    else stats.push({ add: binary ? 0 : +m[1]!, del: binary ? 0 : +m[2]!, binary, path: m[3]! });
  }
  const files: DiffFile[] = [];
  const st = ns.split("\0");
  let k = 0;
  for (let i = 0; i < st.length && st[i]; k++) {
    const code = st[i]![0]!;
    const two = code === "R" || code === "C";
    const s = stats[k];
    const path = two ? st[i + 2]! : st[i + 1]!;
    files.push({
      path, ...(two ? { oldPath: st[i + 1]! } : {}),
      status: code === "A" || code === "C" ? "added" : code === "D" ? "deleted" : code === "R" ? "renamed" : "modified",
      additions: s?.add ?? 0, deletions: s?.del ?? 0, binary: s?.binary ?? false,
    });
    i += two ? 3 : 2;
  }
  let text = new TextDecoder().decode(patch.stdout);
  const truncated = patch.truncated;
  if (truncated) text = text.slice(0, Math.max(0, text.lastIndexOf("\n") + 1));
  return { files, patch: text, truncated };
}

/** Diff two commits/trees by sha or ref. */
export async function diffRange(cwd: string, from: string, to: string, opts: DiffOpts = {}): Promise<DiffResult> {
  const root = await requireRoot(cwd);
  const a = from.length >= 4 && /^[0-9a-f]+$/i.test(from) ? from : await resolveCommit(root, from);
  const b = to.length >= 4 && /^[0-9a-f]+$/i.test(to) ? to : await resolveCommit(root, to);
  return runDiff(root, [a, b], opts);
}

/** Paths in `opts.paths` are relative to the repository root. Works before the first commit. */
export async function diff(cwd: string, source: DiffSource, opts: DiffOpts = {}): Promise<DiffResult> {
  const root = await requireRoot(cwd);
  switch (source.kind) {
    case "uncommitted": {
      const base = (await headSha(root)) ?? (await emptyTree(root));
      return withTempIndex(root, (env) => runDiff(root, ["--cached", base], opts, env));
    }
    case "branch": {
      const head = await headSha(root);
      let base: string;
      if (!head) base = await emptyTree(root);
      else {
        const name = source.base ?? (await defaultBranch(root));
        assertSafeArg(name, "base");
        let tip: string | undefined;
        for (const c of [name, `origin/${name}`]) {
          const r = await git(root, ["rev-parse", "--verify", "--quiet", `${c}^{commit}`]);
          if (r.code === 0) { tip = r.stdout.trim(); break; }
        }
        if (!tip) throw new Error(`base branch "${name}" not found`);
        const mb = await git(root, ["merge-base", tip, head]);
        if (mb.code !== 0) throw new Error(`no common history between "${name}" and HEAD`);
        base = mb.stdout.trim();
      }
      return withTempIndex(root, (env) => runDiff(root, ["--cached", base], opts, env));
    }
    case "commit": {
      if (!/^[0-9a-f]{4,64}$/i.test(source.sha)) throw new Error(`"${source.sha}" is not a commit sha`);
      const sha = await resolveCommit(root, source.sha);
      const p = await git(root, ["rev-parse", "--verify", "--quiet", `${sha}^`]);
      return runDiff(root, [p.code === 0 ? p.stdout.trim() : await emptyTree(root), sha], opts);
    }
    case "range": {
      const [a, b] = [await resolveCommit(root, source.from), await resolveCommit(root, source.to)];
      return runDiff(root, [a, b], opts);
    }
  }
}

// ---------- log / commit / push ----------

export interface LogEntry { sha: string; subject: string; author: string; ts: number }

/** Newest first. Empty before the first commit. `ts` is epoch milliseconds. */
export async function log(cwd: string, limit = 20): Promise<LogEntry[]> {
  const n = Math.max(1, Math.min(1000, Math.floor(limit) || 20));
  const r = await git(cwd, ["log", `-n${n}`, "-z", "--format=%H%x1f%an%x1f%at%x1f%s"]);
  if (r.code !== 0) return [];
  return r.stdout.split("\0").filter(Boolean).map((rec) => {
    const [sha = "", author = "", at = "0", subject = ""] = rec.split("\x1f");
    return { sha, author, subject, ts: Number(at) * 1000 };
  });
}

export async function assertCanCommit(cwd: string): Promise<void> {
  const op = await operationInProgress(cwd);
  if (op) throw new Error(`a ${op} is in progress; finish or abort it first`);
  if ((await gitOk(cwd, ["ls-files", "-u", "-z"])).length) throw new Error("there are unresolved merge conflicts; resolve them first");
}

/** Commit all changes (or only `paths`, relative to the repo root). User hooks run normally. */
export async function commit(cwd: string, o: { message: string; paths?: string[] }): Promise<{ sha: string; subject: string }> {
  const root = await requireRoot(cwd);
  const message = o.message?.trim();
  if (!message) throw new Error("commit message is empty");
  await assertCanCommit(root);
  const tail = o.paths?.length ? ["--", ...o.paths] : [];
  await gitOk(root, ["add", "-A", ...tail]);
  if ((await git(root, ["diff", "--cached", "--quiet", ...tail])).code === 0) throw new Error("nothing to commit");
  const r = await git(root, ["commit", "-F", "-", ...tail], { input: message + "\n", timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`commit failed: ${brief(r.stderr) || brief(r.stdout) || `exit ${r.code}`}`);
  return { sha: (await gitOk(root, ["rev-parse", "HEAD"])).trim(), subject: message.split("\n")[0]! };
}

/** Push the current branch. Never forces; the refspec is explicit so config cannot add a "+". */
export async function push(cwd: string, o: { setUpstream?: boolean } = {}): Promise<{ remote: string; branch: string }> {
  const branch = await currentBranch(cwd);
  if (!branch) throw new Error("HEAD is detached; check out a branch before pushing");
  await assertBranchName(cwd, branch);
  const cfg = async (k: string) => (await git(cwd, ["config", "--get", `branch.${branch}.${k}`])).stdout.trim();
  const upRemote = await cfg("remote");
  const upRef = (await cfg("merge")).replace(/^refs\/heads\//, "");
  if (!upRemote && !o.setUpstream) throw new Error(`branch "${branch}" has no upstream; push with setUpstream to create it on origin`);
  const remote = upRemote || "origin";
  const target = upRef || branch;
  assertSafeArg(remote, "remote");
  const args = ["push", ...(o.setUpstream && !upRemote ? ["-u"] : []), remote, `refs/heads/${branch}:refs/heads/${target}`];
  const r = await git(cwd, args, { timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`push failed: ${brief(r.stderr) || `exit ${r.code}`}`);
  return { remote, branch: target };
}

/** Deterministic one-line message from changed files (no model involved). */
export function suggestCommitMessage(files: { path: string; status?: DiffFile["status"] }[]): string {
  if (!files.length) return "Update files";
  const verbs = new Set(files.map((f) => f.status ?? "modified"));
  const verb = verbs.size === 1 ? ({ added: "Add", deleted: "Remove", renamed: "Rename", modified: "Update" } as const)[[...verbs][0]!] : "Update";
  const base = (p: string) => p.split("/").pop()!;
  if (files.length <= 3) return `${verb} ${files.map((f) => base(f.path)).join(", ")}`;
  const dirs = [...new Set(files.map((f) => f.path.split("/").slice(0, -1).join("/")))];
  return `${verb} ${files.length} files${dirs.length === 1 && dirs[0] ? ` in ${dirs[0]}` : ""}`;
}

