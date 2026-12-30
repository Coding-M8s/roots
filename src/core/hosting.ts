import { currentBranch, defaultBranch, git, assertBranchName, assertSafeArg } from "./git.ts";

/** Runs the host CLI (`gh` / `glab`). Injected in tests so nothing touches the network. */
export type Runner = (cmd: "gh" | "glab", args: string[], o: { cwd: string; input?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;
export type Provider = "github" | "gitlab";

export interface PrRef { number: number; url: string; title: string; state: "open" | "merged" | "closed"; draft: boolean }
export interface PrInfo extends PrRef {
  mergeable: "mergeable" | "conflicting" | "unknown";
  headBranch: string; headSha: string;
  checks: { passed: number; failed: number; pending: number; failedNames: string[] };
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  commentCount: number; body: string;
}
export interface PrComment { author: string; body: string; ts: number; path?: string; line?: number }
export interface IssueRef { number: number; title: string; url: string; state: "open" | "closed"; author: string; labels: string[] }
export interface Issue extends IssueRef { body: string; comments: { author: string; body: string; ts: number }[] }

const TIMEOUT = 60_000;

export const defaultRunner: Runner = async (cmd, args, o) => {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn([cmd, ...args], {
      cwd: o.cwd, stdout: "pipe", stderr: "pipe",
      stdin: o.input === undefined ? "ignore" : Buffer.from(o.input),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" } as Record<string, string>,
    });
  } catch {
    return { code: 127, stdout: "", stderr: `${cmd}: command not found` };
  }
  const t = setTimeout(() => p.kill(), TIMEOUT);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text(), p.exited]);
    return { code, stdout, stderr };
  } finally { clearTimeout(t); }
};

const INSTALL = { gh: "https://cli.github.com", glab: "https://gitlab.com/gitlab-org/cli" };
const LOGIN = { gh: "gh auth login", glab: "glab auth login" };
const brief = (s: string) => s.trim().split("\n").filter(Boolean).slice(-4).join("\n");
const ts = (s?: string | null) => (s ? Date.parse(s) || 0 : 0);

/** Saved mapping of a server name to its kind (`roots host`). Read on every call, so a change applies at once. */
export type HostMap = Record<string, Provider>;
let savedHosts: () => HostMap | undefined = () => undefined;
export function setHostProviders(get: () => HostMap | undefined) { savedHosts = get; }

/** A plain server name such as `git.example.com`: no scheme, port, path or user. Returns it in lower case. */
export function parseHostName(s: string): string {
  const h = s.trim().toLowerCase();
  if (!/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h)) throw new Error(`"${s}" is not a plain server name. Use a name such as git.example.com, without https://, a port or a path.`);
  return h;
}
export function parseProvider(s: string): Provider {
  const v = s.trim().toLowerCase();
  if (v === "github" || v === "gitlab") return v;
  throw new Error(`"${s}" is not a kind of server. Use github or gitlab.`);
}

export const HOST_USAGE = "Usage: roots host [<server> github|gitlab|-]   (- removes the saved kind)";
/** `roots host` and `/host`: list, set or remove the saved kind of a server. Returns the text to show. */
export function editHosts(prefs: { get<T>(k: string): T | undefined; set(k: string, v: unknown): void }, args: string[]): string {
  const cur: HostMap = prefs.get<HostMap>("hostProviders") ?? {};
  if (args.length === 0) {
    const rows = Object.entries(cur).map(([h, p]) => `${h}  ${p}`);
    return rows.length ? `Saved servers\n${rows.join("\n")}` : `No saved servers. github.com, gitlab.com and names containing github or gitlab need no setting.\n${HOST_USAGE}`;
  }
  if (args.length !== 2) throw new Error(HOST_USAGE);
  const host = parseHostName(args[0]!);
  const next = { ...cur };
  if (args[1] === "-") { delete next[host]; prefs.set("hostProviders", next); return `Removed ${host}.`; }
  next[host] = parseProvider(args[1]!);
  prefs.set("hostProviders", next);
  return `${host} is now a ${next[host] === "github" ? "GitHub (gh)" : "GitLab (glab)"} server. Sign in with: ${next[host] === "github" ? "gh" : "glab"} auth login --hostname ${host}`;
}

export function hostOf(url: string): string {
  return /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)/i.exec(url.trim())?.[1]?.toLowerCase() ?? "";
}

/** A saved mapping wins (exact, case-insensitive host); otherwise hosts containing "gitlab" -> glab, "github" -> gh. */
export function providerFromUrl(url: string, hosts: HostMap = {}): Provider | undefined {
  const host = hostOf(url);
  const saved = Object.entries(hosts).find(([k]) => k.toLowerCase() === host)?.[1];
  if (saved === "github" || saved === "gitlab") return saved;
  if (host.includes("gitlab")) return "gitlab";
  if (host.includes("github")) return "github";
  return undefined;
}

function prId(v: number | string): string {
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return s;
  assertSafeArg(s, "pull request");
  if (!/^https:\/\/\S+\/(pull|merge_requests)\/\d+/.test(s)) throw new Error(`"${s}" is not a pull request number or URL`);
  return s;
}
const prNumber = (v: number | string) => { const m = /(\d+)\/?(?:[?#].*)?$/.exec(prId(v).replace(/\/(diffs|files|commits).*$/, "")); return m![1]!; };

/** Check names are written by the pull request author: keep them to one short, plain line. */
const checkName = (raw: string) => raw.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "check";

function classify(items: any[]): PrInfo["checks"] {
  const c = { passed: 0, failed: 0, pending: 0, failedNames: [] as string[] };
  for (const i of items ?? []) {
    const nm = checkName(String(i.name ?? i.context ?? "check"));
    const v = String(i.state ?? (i.status && i.status !== "COMPLETED" ? "PENDING" : i.conclusion) ?? "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(v)) c.passed++;
    else if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(v)) { c.failed++; c.failedNames.push(nm); }
    else c.pending++;
  }
  return c;
}

export function createHosting(run: Runner = defaultRunner, hosts: () => HostMap | undefined = () => savedHosts()) {
  const ready = new Map<string, true>();

  async function provider(cwd: string): Promise<{ p: Provider; cmd: "gh" | "glab" }> {
    const r = await git(cwd, ["remote", "get-url", "origin"]);
    if (r.code !== 0) throw new Error("this repository has no 'origin' remote, so there is no GitHub or GitLab project to talk to");
    const host = hostOf(r.stdout);
    const p = providerFromUrl(r.stdout, hosts());
    if (!p) throw new Error(`cannot tell which kind of server ${host || r.stdout.trim()} is. If it is GitHub, run: roots host ${host || "<server>"} github. If it is GitLab, run: roots host ${host || "<server>"} gitlab`);
    const cmd = p === "github" ? "gh" : "glab";
    const key = `${cmd} ${host}`;
    if (!ready.has(key)) {
      const a = await run(cmd, ["auth", "status", "--hostname", host], { cwd });
      if (a.code === 127) throw new Error(`${cmd} is not installed. Install it from ${INSTALL[cmd]}, then run: ${LOGIN[cmd]}`);
      if (a.code !== 0) throw new Error(`${cmd} is not signed in to ${host}. Run: ${LOGIN[cmd]} --hostname ${host}`);
      ready.set(key, true);
    }
    return { p, cmd };
  }

  async function call(cwd: string, cmd: "gh" | "glab", args: string[], input?: string): Promise<string> {
    const r = await run(cmd, args, { cwd, input });
    if (r.code === 127) throw new Error(`${cmd} is not installed. Install it from ${INSTALL[cmd]}, then run: ${LOGIN[cmd]}`);
    if (r.code !== 0) {
      if (/auth login|not logged in|401|bad credentials/i.test(r.stderr)) throw new Error(`${cmd} is not signed in. Run: ${LOGIN[cmd]}`);
      throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${brief(r.stderr) || brief(r.stdout) || `exit ${r.code}`}`);
    }
    return r.stdout;
  }
  const json = async (cwd: string, cmd: "gh" | "glab", args: string[]) => {
    const out = await call(cwd, cmd, args);
    try { return JSON.parse(out); } catch { throw new Error(`${cmd} returned something that is not JSON`); }
  };

  const normPr = (p: Provider, j: any): PrInfo => p === "github" ? {
    number: j.number, url: j.url, title: j.title ?? "", draft: !!j.isDraft, body: j.body ?? "",
    state: String(j.state).toLowerCase() as PrInfo["state"],
    mergeable: j.mergeable === "MERGEABLE" ? "mergeable" : j.mergeable === "CONFLICTING" ? "conflicting" : "unknown",
    headBranch: j.headRefName ?? "", headSha: j.headRefOid ?? "",
    checks: classify(j.statusCheckRollup ?? []),
    reviewDecision: ({ APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" } as const)[j.reviewDecision as string],
    commentCount: Array.isArray(j.comments) ? j.comments.length : Number(j.comments ?? 0),
  } : {
    number: j.iid, url: j.web_url, title: j.title ?? "", draft: !!(j.draft ?? j.work_in_progress), body: j.description ?? "",
    state: j.state === "merged" ? "merged" : j.state === "closed" ? "closed" : "open",
    mergeable: j.has_conflicts ? "conflicting" : j.detailed_merge_status === "mergeable" || j.merge_status === "can_be_merged" ? "mergeable" : "unknown",
    headBranch: j.source_branch ?? "", headSha: j.sha ?? "",
    checks: classify(j.head_pipeline ? [{ name: "pipeline", state: ({ success: "SUCCESS", failed: "FAILURE", canceled: "CANCELLED" } as Record<string, string>)[j.head_pipeline.status] ?? "PENDING" }] : []),
    commentCount: Number(j.user_notes_count ?? 0),
  };
  const PR_FIELDS = "number,url,title,state,isDraft,mergeable,headRefName,headRefOid,statusCheckRollup,reviewDecision,comments,body";
  const refOf = (i: PrInfo): PrRef => ({ number: i.number, url: i.url, title: i.title, state: i.state, draft: i.draft });

  const self = {
    /** Open a PR/MR for the current branch. The branch must already be pushed. */
    async createPr(cwd: string, o: { title: string; body: string; base?: string; draft?: boolean }): Promise<{ url: string; number: number }> {
      const branch = await currentBranch(cwd);
      if (!branch) throw new Error("HEAD is detached; check out a branch first");
      const def = await defaultBranch(cwd);
      if (branch === def) throw new Error(`you are on the default branch (${def}); switch to a feature branch before opening a pull request`);
      if (!o.title?.trim()) throw new Error("title is empty");
      const base = o.base ?? def;
      await assertBranchName(cwd, base);
      const { cmd } = await provider(cwd);
      const out = cmd === "gh"
        ? await call(cwd, cmd, ["pr", "create", `--title=${o.title}`, "--body-file=-", `--base=${base}`, `--head=${branch}`, ...(o.draft ? ["--draft"] : [])], o.body ?? "")
        : await call(cwd, cmd, ["mr", "create", `--title=${o.title}`, `--description=${o.body ?? ""}`, `--target-branch=${base}`, `--source-branch=${branch}`, "--yes", ...(o.draft ? ["--draft"] : [])]);
      const m = /https?:\/\/\S+\/(?:pull|merge_requests)\/(\d+)/.exec(out);
      if (!m) throw new Error(`${cmd} did not print the new pull request URL`);
      return { url: m[0], number: Number(m[1]) };
    },

    /** The newest PR whose head is `branch` (default: current branch), open ones first. */
    async findPr(cwd: string, branch?: string): Promise<PrRef | undefined> {
      const b = branch ?? (await currentBranch(cwd));
      if (!b) return undefined;
      await assertBranchName(cwd, b);
      const { p, cmd } = await provider(cwd);
      const arr = p === "github"
        ? await json(cwd, cmd, ["pr", "list", `--head=${b}`, "--state=all", "--limit=10", "--json", PR_FIELDS])
        : await json(cwd, cmd, ["mr", "list", `--source-branch=${b}`, "--all", "--output", "json"]);
      const refs = (arr as any[]).map((j) => refOf(normPr(p, j)));
      return refs.find((r) => r.state === "open") ?? refs[0];
    },

    async getPr(cwd: string, numberOrUrl: number | string): Promise<PrInfo> {
      const id = prId(numberOrUrl);
      const { p, cmd } = await provider(cwd);
      return normPr(p, p === "github" ? await json(cwd, cmd, ["pr", "view", id, "--json", PR_FIELDS]) : await json(cwd, cmd, ["mr", "view", id, "--output", "json"]));
    },

    async listPrs(cwd: string, limit = 30): Promise<PrRef[]> {
      const { p, cmd } = await provider(cwd);
      const n = String(Math.max(1, Math.min(100, Math.floor(limit))));
      const arr = p === "github" ? await json(cwd, cmd, ["pr", "list", `--limit=${n}`, "--json", PR_FIELDS]) : await json(cwd, cmd, ["mr", "list", `--per-page=${n}`, "--output", "json"]);
      return (arr as any[]).map((j) => refOf(normPr(p, j)));
    },

    async prDiff(cwd: string, n: number | string): Promise<string> {
      const id = prId(n);
      const { cmd } = await provider(cwd);
      return cmd === "gh" ? call(cwd, cmd, ["pr", "diff", id, "--color=never"]) : call(cwd, cmd, ["mr", "diff", id, "--raw"]);
    },

    /** Conversation comments, review summaries and inline review comments, oldest first. */
    async prComments(cwd: string, n: number | string): Promise<PrComment[]> {
      const num = prNumber(n);
      const { p, cmd } = await provider(cwd);
      const flat = async (path: string) => p === "github"
        ? (await json(cwd, cmd, ["api", "--paginate", "--slurp", path]) as any[][]).flat()
        : ndjson(await call(cwd, cmd, ["api", "--paginate", "--output", "ndjson", path]));
      let out: PrComment[];
      if (p === "github") {
        const [inline, convo, reviews] = await Promise.all([
          flat(`repos/{owner}/{repo}/pulls/${num}/comments`), flat(`repos/{owner}/{repo}/issues/${num}/comments`), flat(`repos/{owner}/{repo}/pulls/${num}/reviews`),
        ]);
        out = [
          ...inline.map((c) => ({ author: c.user?.login ?? "", body: c.body ?? "", ts: ts(c.created_at), path: c.path, line: c.line ?? c.original_line ?? undefined })),
          ...convo.map((c) => ({ author: c.user?.login ?? "", body: c.body ?? "", ts: ts(c.created_at) })),
          ...reviews.filter((r) => r.body).map((r) => ({ author: r.user?.login ?? "", body: r.body, ts: ts(r.submitted_at) })),
        ];
      } else {
        out = (await flat(`projects/:id/merge_requests/${num}/notes`)).filter((c) => !c.system).map((c) => ({
          author: c.author?.username ?? "", body: c.body ?? "", ts: ts(c.created_at), path: c.position?.new_path, line: c.position?.new_line ?? undefined,
        }));
      }
      return out.sort((a, b) => a.ts - b.ts);
    },

    async commentPr(cwd: string, n: number | string, body: string): Promise<void> {
      if (!body.trim()) throw new Error("comment is empty");
      const id = prId(n);
      const { cmd } = await provider(cwd);
      if (cmd === "gh") await call(cwd, cmd, ["pr", "comment", id, "--body-file=-"], body);
      else await call(cwd, cmd, ["api", "--method", "POST", `projects/:id/merge_requests/${prNumber(n)}/notes`, "--raw-field", `body=${body}`]);
    },

    /**
     * Merge only if the PR head is still `expectedHeadSha` (also enforced server-side where supported).
     * Returns false when the server accepted the merge but has not done it yet: GitLab waits for a running
     * pipeline, GitHub can use a merge queue.
     */
    async mergePr(cwd: string, n: number | string, o: { method: "merge" | "squash" | "rebase"; expectedHeadSha: string }): Promise<boolean> {
      if (!/^[0-9a-f]{7,64}$/i.test(o.expectedHeadSha ?? "")) throw new Error("expectedHeadSha is required (the head commit you reviewed)");
      const id = prId(n);
      const pr = await self.getPr(cwd, id);
      if (pr.state !== "open") throw new Error(`pull request #${pr.number} is ${pr.state}, not open`);
      if (!pr.headSha.toLowerCase().startsWith(o.expectedHeadSha.toLowerCase()) && !o.expectedHeadSha.toLowerCase().startsWith(pr.headSha.toLowerCase())) {
        throw new Error(`pull request #${pr.number} changed since you looked (head is now ${pr.headSha.slice(0, 8)}); review it again before merging`);
      }
      const { cmd } = await provider(cwd);
      if (cmd === "gh") await call(cwd, cmd, ["pr", "merge", id, `--${o.method}`, `--match-head-commit=${pr.headSha}`]);
      else await call(cwd, cmd, ["mr", "merge", id, "--yes", `--sha=${pr.headSha}`, ...(o.method === "squash" ? ["--squash"] : o.method === "rebase" ? ["--rebase"] : [])]);
      return (await self.getPr(cwd, id).catch(() => undefined))?.state === "merged";
    },

    async checkoutPr(cwd: string, n: number | string): Promise<void> {
      const id = prId(n);
      const { cmd } = await provider(cwd);
      await call(cwd, cmd, cmd === "gh" ? ["pr", "checkout", id] : ["mr", "checkout", id]);
    },

    async listIssues(cwd: string, o: { search?: string; limit?: number } = {}): Promise<IssueRef[]> {
      const n = String(Math.max(1, Math.min(100, Math.floor(o.limit ?? 30))));
      const { p, cmd } = await provider(cwd);
      const arr: any[] = p === "github"
        ? await json(cwd, cmd, ["issue", "list", `--limit=${n}`, "--state=open", ...(o.search ? [`--search=${o.search}`] : []), "--json", "number,title,url,state,author,labels"])
        : await json(cwd, cmd, ["issue", "list", `--per-page=${n}`, ...(o.search ? [`--search=${o.search}`] : []), "--output", "json"]);
      return arr.map((j) => normIssue(p, j));
    },

    async getIssue(cwd: string, n: number | string): Promise<Issue> {
      const num = prNumber(n);
      const { p, cmd } = await provider(cwd);
      if (p === "github") {
        const j = await json(cwd, cmd, ["issue", "view", num, "--json", "number,title,body,url,state,author,labels,comments"]);
        return { ...normIssue(p, j), body: j.body ?? "", comments: (j.comments ?? []).map((c: any) => ({ author: c.author?.login ?? "", body: c.body ?? "", ts: ts(c.createdAt) })) };
      }
      const j = await json(cwd, cmd, ["issue", "view", num, "--output", "json"]);
      const notes = (ndjson(await call(cwd, cmd, ["api", "--paginate", "--output", "ndjson", `projects/:id/issues/${num}/notes`]))).filter((c) => !c.system);
      return { ...normIssue(p, j), body: j.description ?? "", comments: notes.map((c) => ({ author: c.author?.username ?? "", body: c.body ?? "", ts: ts(c.created_at) })).sort((a, b) => a.ts - b.ts) };
    },
  };
  return self;
}

/** One JSON value per line; a line may also hold a whole page (an array). */
function ndjson(out: string): any[] {
  try { return out.split("\n").filter((l) => l.trim()).flatMap((l) => JSON.parse(l)); } catch { throw new Error("glab returned something that is not JSON"); }
}

function normIssue(p: Provider, j: any): IssueRef {
  return p === "github"
    ? { number: j.number, title: j.title ?? "", url: j.url, state: String(j.state).toLowerCase() === "open" ? "open" : "closed", author: j.author?.login ?? "", labels: (j.labels ?? []).map((l: any) => l.name) }
    : { number: j.iid, title: j.title ?? "", url: j.web_url, state: j.state === "opened" ? "open" : "closed", author: j.author?.username ?? "", labels: (j.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)) };
}

/** Plain sentences for what changed between two snapshots of a PR. Pure; used by a watcher. */
export function diffPrState(prev: PrInfo, next: PrInfo): string[] {
  const out: string[] = [];
  const n = `Pull request #${next.number}`;
  if (prev.state !== next.state) {
    out.push(next.state === "merged" ? `${n} was merged.` : next.state === "closed" ? `${n} was closed.` : `${n} was reopened.`);
    if (next.state !== "open") return out;
  }
  if (prev.headSha !== next.headSha && next.headSha) out.push(`New commit pushed (${next.headSha.slice(0, 7)}).`);
  const newlyFailed = next.checks.failedNames.filter((x) => !prev.checks.failedNames.includes(x));
  if (newlyFailed.length) out.push(`Checks failed: ${newlyFailed.join(", ")}.`);
  const settled = (c: PrInfo["checks"]) => c.pending === 0 && c.failed === 0 && c.passed > 0;
  if (settled(next.checks) && !settled(prev.checks)) out.push("All checks passed.");
  else if (prev.checks.failed > 0 && next.checks.failed === 0 && next.checks.pending > 0) out.push("Failing checks are running again.");
  if (prev.mergeable !== "conflicting" && next.mergeable === "conflicting") out.push("The branch now has merge conflicts.");
  else if (prev.mergeable === "conflicting" && next.mergeable !== "conflicting") out.push("Merge conflicts are resolved.");
  if (prev.reviewDecision !== next.reviewDecision && next.reviewDecision) {
    out.push(next.reviewDecision === "approved" ? "The pull request was approved." : next.reviewDecision === "changes_requested" ? "A reviewer requested changes." : "A review is required.");
  }
  if (next.commentCount > prev.commentCount) { const d = next.commentCount - prev.commentCount; out.push(`${d} new comment${d === 1 ? "" : "s"}.`); }
  if (prev.draft && !next.draft) out.push("The pull request is ready for review.");
  return out;
}

export const {
  createPr, findPr, getPr, listPrs, prDiff, prComments, commentPr, mergePr, checkoutPr, listIssues, getIssue,
} = createHosting();
