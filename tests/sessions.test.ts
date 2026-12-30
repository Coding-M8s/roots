import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { decideForUser, isProjectFile } from "../src/core/access.ts";
import { attachPaste, droppedImage, mentionedFiles, PASTE_ATTACHMENT_BYTES } from "../src/core/attachments.ts";
import { restore, save } from "../src/core/checkpoints.ts";
import { McpStore, parseVar, resolveMcp } from "../src/core/mcp.ts";
import { SessionPool } from "../src/core/pool.ts";
import type { AgentEvent, AgentRequest, AgentSession } from "../src/core/types.ts";
import { parsePeriod, usageTotals } from "../src/core/usage.ts";
import { Automation } from "../src/cli/automation.ts";
import type { PrInfo } from "../src/core/hosting.ts";
import { makeApp, waitFor } from "./helpers.ts";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "roots-s-")));
async function repo() {
  const dir = tmp();
  for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await Bun.spawn(["git", ...a], { cwd: dir }).exited;
  writeFileSync(join(dir, "a.txt"), "one\n");
  await Bun.spawn(["git", "add", "."], { cwd: dir }).exited;
  await Bun.spawn(["git", "commit", "-qm", "first"], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).exited;
  return dir;
}
async function start(opts: Parameters<typeof makeApp>[0] = {}, cwd = "/tmp/proj") {
  const t = makeApp(opts);
  await t.ctl.init();
  await t.ctl.newSession(cwd);
  await t.ctl.switchAgent("mock-a");
  return t;
}
const users = (t: Awaited<ReturnType<typeof start>>) => t.ctl.getState().messages.filter((m) => m.role === "user").map((m) => m.content);

describe("access level decisions", () => {
  const ev = (over: object) => ({ type: "permission.requested", requestId: "r", title: "t", options: [{ id: "always", label: "", decision: "allow_always" }, { id: "once", label: "", decision: "allow_once" }, { id: "no", label: "", decision: "deny" }], ...over }) as Extract<AgentEvent, { type: "permission.requested" }>;
  test("edits accepts only edits whose every path is in the project", () => {
    const d = tmp();
    const f = join(d, "x.ts");
    expect(decideForUser("edits", ev({ toolKind: "edit", paths: [f] }), d)?.id).toBe("once");
    for (const bad of [{ toolKind: "execute", paths: [f] }, { toolKind: "edit" }, { toolKind: "edit", paths: [] }, { paths: [f] }, { toolKind: "edit", paths: [f, "/etc/passwd"] }, { toolKind: "edit", paths: ["x.ts"] }, { toolKind: "edit", paths: [join(d, "../y")] }]) {
      expect(decideForUser("edits", ev(bad), d)).toBeUndefined();
    }
    expect(decideForUser("ask", ev({ toolKind: "edit", paths: [f] }), d)).toBeUndefined();
    expect(decideForUser("auto", ev({ toolKind: "edit", paths: [f] }), d)).toBeUndefined();
    expect(decideForUser("full", ev({ toolKind: "execute" }), d)?.id).toBe("once");
  });
  test("a question sent as a permission request is never answered by Roots", () => {
    expect(decideForUser("full", ev({ toolCallId: "interaction_1" }), tmp())).toBeUndefined();
  });
  test("links out of the project and Git data do not count as project files", () => {
    const d = tmp();
    const other = tmp();
    symlinkSync(other, join(d, "link"));
    mkdirSync(join(d, ".git/hooks"), { recursive: true });
    expect(isProjectFile(join(d, "link/new.ts"), d)).toBe(false);
    expect(isProjectFile(join(d, ".git/hooks/pre-commit"), d)).toBe(false);
    expect(isProjectFile(join(d, "deep/new/file.ts"), d)).toBe(true);
    expect(isProjectFile(d, d)).toBe(false);
  });
  test("refuse links that leave the project, with or without a target", () => {
    const d = tmp();
    const other = tmp();
    writeFileSync(join(other, "there.md"), "x");
    symlinkSync(join(other, "missing.md"), join(d, "notes.md"));
    symlinkSync(join(other, "there.md"), join(d, "there.md"));
    expect(isProjectFile(join(d, "notes.md"), d)).toBe(false);
    expect(isProjectFile(join(d, "notes.md/new.ts"), d)).toBe(false);
    expect(isProjectFile(join(d, "there.md"), d)).toBe(false);
    expect(isProjectFile(join(d, "new.md"), d)).toBe(true);
  });
});

describe("access level in the controller", () => {
  const ask = { script: { permission: { title: "p" }, deltas: ["ok"] } };
  test("a session saved at full access opens at ask", async () => {
    const t = await start();
    const id = t.ctl.getState().session!.id;
    t.ctl.setAccess("full");
    expect(t.ctl.forkSession().access).toBe("ask");
    await t.ctl.resumeSession(id);
    expect(t.ctl.getState().session!.access).toBe("ask");
    expect(t.repos.sessions.get(id)!.access).toBe("ask");
    await t.ctl.resumeSession(id, { access: "full" });
    expect(t.ctl.getState().session!.access).toBe("full");
  });
  test("full: Roots answers for an agent that always asks; ask waits for the user", async () => {
    const t = await start({ mocks: { "mock-a": ask } });
    const a = t.adapter("mock-a");
    const caps = await a.getCapabilities();
    a.getCapabilities = async () => ({ ...caps, accessLevels: ["ask", "edits", "full"], accessEnforcedBy: "roots" });
    t.ctl.setAccess("full");
    await t.ctl.submit("go");
    expect(a.permissionResponses.map((r) => r.optionId)).toEqual(["allow"]);
    expect(a.received[0]!.access).toBe("full");
    t.ctl.setAccess("ask");
    void t.ctl.submit("again");
    await waitFor(() => !!t.ctl.getState().activeTurn?.permission);
    expect(a.permissionResponses.length).toBe(1);
    await t.ctl.cancel();
  });
  test("a level the agent does not have falls back to ask, and says so", async () => {
    const t = await start();
    t.ctl.setAccess("full");
    await t.ctl.submit("go");
    expect(t.adapter("mock-a").received[0]!.access).toBe("ask");
    expect(t.ctl.getState().messages.some((m) => m.role === "system" && m.content.includes('no "full" access level'))).toBe(true);
  });
  test("new sessions start with ask; a stored default of full is ignored", async () => {
    const t = await start();
    expect(t.ctl.getState().session!.access).toBe("ask");
    t.config.preferences.set("defaultAccess", "full");
    expect((await t.ctl.newSession("/tmp/proj")).access).toBe("ask");
    t.config.preferences.set("defaultAccess", "edits");
    expect((await t.ctl.newSession("/tmp/proj")).access).toBe("edits");
  });
});

describe("queue, steer and goal", () => {
  test("messages sent during a turn run after it, in order", async () => {
    const t = await start({ mocks: { "mock-a": { script: { permission: { title: "p" }, deltas: ["ok"] } } } });
    const first = t.ctl.submit("one");
    await waitFor(() => !!t.ctl.getState().activeTurn?.permission);
    expect(await t.ctl.submit("two")).toBe("queued");
    expect(await t.ctl.submit("three")).toBe("queued");
    t.adapter("mock-a").script = { deltas: ["ok"] };
    await t.ctl.respondToPermission(t.ctl.getState().activeTurn!.permission!.requestId, "allow");
    await first;
    expect(users(t)).toEqual(["one", "two", "three"]);
    expect(t.ctl.getState().queue).toEqual([]);
  });
  test("a cancel pauses the queue; it survives a restart and waits for the user", async () => {
    const t = await start({ mocks: { "mock-a": { script: { holdUntilAbort: true } } } });
    const first = t.ctl.submit("one");
    await waitFor(() => t.ctl.getState().busy && !!t.ctl.getState().activeTurn);
    await t.ctl.submit("two");
    await t.ctl.cancel();
    await first;
    expect(t.ctl.getState()).toMatchObject({ queuePaused: true, busy: false });
    const other = t.ctl.sibling();
    await other.resumeSession(t.ctl.getState().session!.id);
    expect(other.getState().queue.map((q) => q.text)).toEqual(["two"]);
    expect(other.getState().queuePaused).toBe(true);
    t.adapter("mock-a").script = { deltas: ["ok"] };
    await other.resumeQueue();
    expect(other.getState().messages.filter((m) => m.role === "user").at(-1)!.content).toBe("two");
  });
  test("steer goes into the running turn, or to the queue when refused", async () => {
    const t = await start({ mocks: { "mock-a": { script: { holdUntilAbort: true } } } });
    const a = t.adapter("mock-a");
    const caps = await a.getCapabilities();
    a.getCapabilities = async () => ({ ...caps, steer: true });
    const got: string[] = [];
    (a as any).steer = async (_s: AgentSession, text: string) => { got.push(text); return got.length === 1; };
    const turn = t.ctl.submit("one");
    await waitFor(() => !!t.ctl.getState().activeTurn);
    expect(await t.ctl.steer("left")).toBe("steered");
    expect(await t.ctl.steer("right")).toBe("queued");
    expect(users(t)).toEqual(["one", "left"]);
    await t.ctl.cancel(); await turn;
  });
  test("a goal repeats until the agent reports it, and is bounded", async () => {
    const t = await start({ mocks: { "mock-a": { script: { deltas: ["not yet"] } } } });
    await t.ctl.setGoal("tests pass");
    expect(t.adapter("mock-a").received.length).toBe(10);
    expect(t.ctl.getState().goal).toBeUndefined();
    t.adapter("mock-a").script = { deltas: ["fine\nGOAL REACHED"] };
    await t.ctl.setGoal("docs exist");
    expect(t.adapter("mock-a").received.length).toBe(11);
    expect(t.ctl.getState().messages.at(-1)!.content).toBe("Goal reached: docs exist");
  });
});

describe("context", () => {
  test("a raw command has no history before it; the next message brings the history", async () => {
    const t = await start();
    await t.ctl.submit("remember blue");
    await t.ctl.switchAgent("mock-b");
    await t.ctl.submit("/compact", { raw: true });
    await t.ctl.submit("go on");
    const [raw, next] = t.adapter("mock-b").received as [AgentRequest, AgentRequest];
    expect(raw).toMatchObject({ prompt: "/compact", rawCommand: true });
    expect(raw.handoffContext).toBeUndefined();
    expect(next.handoffContext).toContain("remember blue");
  });
  test("fresh start: new native session, nothing from before is sent", async () => {
    const t = await start();
    await t.ctl.submit("old secret plan");
    await t.ctl.freshStart();
    await t.ctl.submit("new topic");
    await t.ctl.switchAgent("mock-b");
    await t.ctl.submit("and you?");
    expect(t.adapter("mock-a").created.length).toBe(2);
    expect(t.adapter("mock-a").received[1]!.handoffContext).toBeUndefined();
    const h = t.adapter("mock-b").received[0]!.handoffContext!;
    expect(h).toContain("new topic");
    expect(h).not.toContain("old secret plan");
  });
  test("fork copies the conversation and leaves the original alone", async () => {
    const t = await start();
    await t.ctl.submit("base");
    const id = t.ctl.getState().session!.id;
    const row = t.ctl.forkSession();
    await t.ctl.resumeSession(row.id);
    await t.ctl.submit("branch");
    expect(users(t)).toEqual(["base", "branch"]);
    expect(t.repos.messages.listBySession(id).filter((m) => m.role === "user").length).toBe(1);
    expect(t.adapter("mock-a").received[1]!.handoffContext).toContain("base");
  });
});

describe("rewind with files", () => {
  test("removes later messages, restores files, can be undone", async () => {
    const dir = await repo();
    const t = makeApp();
    Object.assign((t.ctl as any).deps, {
      checkpoint: save, restoreCheckpoint: async (c: string, s: string, id: string) => (await restore(c, id, { sessionId: s })).safety,
    });
    await t.ctl.newSession(dir);
    await t.ctl.switchAgent("mock-a");
    const a = t.adapter("mock-a");
    const run = a.execute.bind(a);
    let n = 0;
    a.execute = (s, r, sig) => { writeFileSync(join(dir, "a.txt"), `turn ${++n}\n`); if (n === 2) writeFileSync(join(dir, "new.txt"), "x"); return run(s, r, sig); };
    await t.ctl.submit("first");
    await t.ctl.submit("second");
    const p = t.ctl.rewindPoints();
    expect(p.map((x) => x.text)).toEqual(["second", "first"]);
    const r = await t.ctl.rewind(p[0]!.messageId, { files: true });
    expect(r.prompt).toBe("second");
    expect(users(t)).toEqual(["first"]);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("turn 1\n");
    expect(await Bun.file(join(dir, "new.txt")).exists()).toBe(false);
    await restore(dir, r.undo!);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("turn 2\n");
  });
});

describe("parallel sessions", () => {
  test("leaving a working session keeps it running; a notice says when it is done", async () => {
    const t = await start({ mocks: { "mock-a": { script: { permission: { title: "p" }, deltas: ["ok"] } } } });
    const pool = new SessionPool(t.ctl);
    const notes: string[] = [];
    pool.onNotice((n) => notes.push(n.kind));
    const id = t.ctl.getState().session!.id;
    const turn = t.ctl.submit("long work");
    await waitFor(() => !!t.ctl.getState().activeTurn?.permission);
    await pool.newSession("/tmp/proj");
    expect(pool.current).not.toBe(t.ctl);
    expect(pool.activity().get(id)).toBe("waiting");
    // The new session works on the same agent at the same time.
    t.adapter("mock-a").script = { deltas: ["second"] };
    await pool.current.switchAgent("mock-a");
    await pool.current.submit("short");
    expect(t.ctl.getState().busy).toBe(true);
    const perm = t.ctl.getState().activeTurn!.permission!;
    await t.ctl.respondToPermission(perm.requestId, "allow");
    await turn;
    expect(notes).toContain("finished");
    await pool.open(id);
    expect(pool.current).toBe(t.ctl);
    expect(pool.current.getState().messages.some((m) => m.role === "assistant" && m.status === "complete")).toBe(true);
    await pool.dispose();
  });
  test("startInBackground runs another session without leaving this one", async () => {
    const t = await start();
    const pool = new SessionPool(t.ctl);
    const row = t.repos.sessions.create("/tmp/proj", "bg", "mock-b");
    const c = await pool.startInBackground(row, "hi");
    await waitFor(() => !c.getState().busy && c.getState().messages.length > 1);
    expect(pool.current).toBe(t.ctl);
    expect(t.repos.messages.listBySession(row.id).at(-1)).toMatchObject({ role: "assistant", status: "complete" });
    await pool.dispose();
  });
});

describe("schedules and watched pull requests", () => {
  const pr = (over: Partial<PrInfo> = {}): PrInfo => ({ number: 7, url: "https://x/7", title: "t", state: "open", draft: false, mergeable: "mergeable", headBranch: "b", headSha: "s", checks: { passed: 0, failed: 0, pending: 1, failedNames: [] }, commentCount: 0, body: "", ...over });
  test("a due schedule runs once, also with two Roots open", async () => {
    const t = await start();
    const rows = [0, 1].map(() => t.repos.schedules);
    t.repos.schedules.create({ name: "s", projectPath: "/tmp/proj", prompt: "daily work", rule: "every 1h", instanceId: "mock-b", nextRunAt: 1000 });
    const stale = rows[0]!.due(2000)[0]!;
    const pool = new SessionPool(t.ctl);
    const auto = new Automation(pool, tmpdir(), () => {});
    await auto.runDue(2000);
    expect(rows[1]!.claim(stale, 5000, 2000)).toBe(false);
    await waitFor(() => t.repos.schedules.list()[0]!.lastResult === "finished");
    expect(t.adapter("mock-b").received.map((r) => r.prompt)).toEqual(["daily work"]);
    expect(t.repos.schedules.list()[0]!.nextRunAt).toBe(2000 + 3_600_000);
    await pool.dispose();
  });
  test("a sign-in that needs a person is refused for work that runs by itself", async () => {
    const t = await start();
    t.repos.instances.upsert({ id: "agy", driverId: "antigravity", displayName: "AG", authMethodId: "antigravity_login", optedInAuthMethods: ["antigravity_login"] });
    t.config.reload();
    t.repos.schedules.create({ name: "s", projectPath: "/tmp/proj", prompt: "x", rule: "every 1h", instanceId: "agy", nextRunAt: 1 });
    const pool = new SessionPool(t.ctl);
    await new Automation(pool, tmpdir(), () => {}).runDue(5);
    expect(t.repos.schedules.list()[0]!.lastResult).toContain("only while you drive the session");
    expect(t.repos.sessions.list().length).toBe(1);
    await pool.dispose();
  });
  test("a failed check wakes the session; a merge ends the watch", async () => {
    const t = await start();
    const pool = new SessionPool(t.ctl);
    let now = pr({ checks: { passed: 0, failed: 1, pending: 0, failedNames: ["lint"] } });
    const auto = new Automation(pool, tmpdir(), () => {}, async () => now);
    auto.watches.put({ sessionId: t.ctl.getState().session!.id, cwd: "/tmp/proj", number: 7, url: "https://x/7", last: pr(), wakes: 0, failures: 0 });
    await auto.checkWatches();
    await waitFor(() => !t.ctl.getState().busy && t.adapter("mock-a").received.length === 1);
    expect(t.adapter("mock-a").received[0]!.prompt).toContain("lint");
    await auto.checkWatches();
    expect(t.adapter("mock-a").received.length).toBe(1);
    now = pr({ state: "merged" });
    await auto.checkWatches();
    expect(auto.watches.list()).toEqual([]);
    expect(t.adapter("mock-a").received.length).toBe(1);
    await pool.dispose();
  });
});

describe("shared MCP servers", () => {
  test("secrets are only stored as references and resolved late", async () => {
    const { repos } = makeApp();
    const store = new McpStore(repos.prefs);
    expect(parseVar("GITHUB_TOKEN")).toEqual(["GITHUB_TOKEN", "${GITHUB_TOKEN}"]);
    expect(parseVar("Authorization=Bearer ${T}")).toEqual(["Authorization", "Bearer ${T}"]);
    expect(() => parseVar("GITHUB_TOKEN=abc123")).toThrow("looks like a secret");
    store.add({ name: "gh", command: "x", args: ["--a"], vars: [["GITHUB_TOKEN", "${GITHUB_TOKEN}"]], enabled: true });
    store.add({ name: "docs", url: "https://d.example/mcp", vars: [], enabled: true });
    store.add({ name: "docs", url: "https://d.example/mcp", vars: [], enabled: false, project: "/p" });
    expect(store.forProject("/p").map((e) => e.name)).toEqual(["gh"]);
    expect(await resolveMcp(store.forProject("/p"), async () => "v")).toEqual({ servers: [{ name: "gh", command: "x", args: ["--a"], env: { GITHUB_TOKEN: "v" } }], problems: [] });
    const miss = await resolveMcp(store.forProject("/q"), async () => undefined);
    expect(miss.servers.map((s) => s.name)).toEqual(["docs"]);
    expect(miss.problems[0]).toContain("GITHUB_TOKEN is not set");
  });
  test("bad entries are refused", () => {
    const store = new McpStore(makeApp().repos.prefs);
    for (const e of [{ name: "Bad Name", command: "x" }, { name: "roots", command: "x" }, { name: "a" }, { name: "a", command: "x", url: "https://x" }, { name: "a", url: "http://far.example" }, { name: "a", url: "https://u:p@x.example" }]) {
      expect(() => store.add({ vars: [], enabled: true, ...e })).toThrow();
    }
  });
});

describe("usage and attachments", () => {
  test("large pastes keep every UTF-8 byte in a private attachment", () => {
    const dir = tmp();
    const text = "é".repeat(PASTE_ATTACHMENT_BYTES / 2);
    expect(attachPaste(text.slice(1) + "x", dir)).toBeUndefined();
    const attachment = attachPaste(text, dir)!;
    expect(attachment).toMatchObject({ kind: "file", pasteBytes: PASTE_ATTACHMENT_BYTES });
    expect(statSync(attachment.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(attachment.path, "utf8")).toBe(text);
  });

  test("only the last report of a turn counts", () => {
    const { repos } = makeApp();
    const s = repos.sessions.create("/p");
    const add = (seq: number, turnId: string, p: object) => repos.events.append({ rootsSessionId: s.id, instanceId: "claude", turnId, ts: Date.now(), seq, type: "usage.updated", ...p } as AgentEvent);
    add(1, "t1", { inputTokens: 10, outputTokens: 1 });
    add(2, "t1", { inputTokens: 30, outputTokens: 5, costUsd: 0.5 });
    add(3, "t2", { inputTokens: 5, outputTokens: 5 });
    expect(usageTotals(repos, 0, "agent")).toEqual([{ key: "claude", totals: { turns: 2, input: 35, cached: 0, output: 10, cost: 0.5, priced: 1 } }]);
    expect(parsePeriod("7d")).toBe(604_800_000);
    expect(parsePeriod("soon")).toBeUndefined();
  });
  test("@file finds real files only; a dropped image path is recognised by content", () => {
    const d = tmp();
    writeFileSync(join(d, "my file.md"), "x");
    writeFileSync(join(d, "pic.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    writeFileSync(join(d, "fake.png"), "text");
    expect(mentionedFiles('see @"my file.md", @pic.png. and @types/node', d)).toEqual([{ path: join(d, "my file.md"), kind: "file" }, { path: join(d, "pic.png"), kind: "image", mimeType: "image/png" }]);
    expect(droppedImage(`'${join(d, "pic.png")}'`)?.kind).toBe("image");
    expect(droppedImage(join(d, "fake.png"))).toBeUndefined();
    expect(droppedImage("hello")).toBeUndefined();
  });
});
