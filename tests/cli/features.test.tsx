import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink-testing-library";
import { App } from "../../src/cli/App.tsx";
import { DiffView, commentsToPrompt, diffRows, type ReviewComment } from "../../src/cli/components/DiffView.tsx";
import { QuestionPrompt } from "../../src/cli/components/QuestionPrompt.tsx";
import { patchFiles } from "../../src/cli/sessionCommands.ts";
import { serveTasks } from "../../src/cli/tasks.ts";
import { signInCommand } from "../../src/cli/login.ts";
import { SessionPool } from "../../src/core/pool.ts";
import type { QuestionAnswers } from "../../src/core/types.ts";
import { makeApp, tempDbPath, waitFor } from "../helpers.ts";

const instances: ReturnType<typeof render>[] = [];
const mount = (el: React.ReactElement) => { const r = render(el); instances.push(r); return r; };
afterEach(() => { while (instances.length) instances.pop()!.unmount(); });
const tick = (ms = 40) => Bun.sleep(ms);
const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", ctrlT: "\x14", ctrlS: "\x13" };
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "roots-ui-")));
const sh = async (cwd: string, ...a: string[]) => { await Bun.spawn(a, { cwd, stdout: "ignore", stderr: "ignore" }).exited; };
async function repo() {
  const dir = tmp();
  await sh(dir, "git", "init", "-q", "-b", "main");
  await sh(dir, "git", "config", "user.email", "t@example.com");
  await sh(dir, "git", "config", "user.name", "T");
  writeFileSync(join(dir, "alpha.txt"), "one\n");
  await sh(dir, "git", "add", ".");
  await sh(dir, "git", "commit", "-qm", "first");
  return dir;
}

async function app(opts: Parameters<typeof makeApp>[0] = {}, cwd = "/tmp/proj") {
  const t = makeApp(opts);
  await t.ctl.init();
  await t.ctl.newSession(cwd);
  await t.ctl.switchAgent("mock-a");
  const pool = new SessionPool(t.ctl);
  const r = mount(<App controller={t.ctl} pool={pool} cwd={cwd} dataDir={tmp()} dbPath="/tmp/x.db" />);
  await waitFor(() => !!r.lastFrame()?.includes("Roots"), 3000);
  const type = async (s: string) => { r.stdin.write(s); await tick(); };
  const enter = async (s: string) => { await type(s); await type(KEY.enter); };
  // The tick lets a view that just appeared start to listen for keys.
  const shows = (s: string) => waitFor(() => !!r.lastFrame()?.includes(s), 4000).then(() => tick(), () => { throw new Error(`not shown: ${s}\n${r.lastFrame()}`); });
  return { ...t, pool, r, type, enter, shows };
}

describe("/model list", () => {
  const two = { mocks: { "mock-b": { models: ["gpt-x", "sonnet-y"] } } };
  test("shows the agents first, then the models of the chosen agent, and Esc goes back", async () => {
    const a = await app(two);
    await a.enter("/model");
    await a.shows("mock-b");
    expect(a.r.lastFrame()).not.toContain("gpt-x");
    await a.type("b");
    await a.type(KEY.enter);
    await a.shows("gpt-x");
    expect(a.r.lastFrame()!.split("type to filter")[0]).not.toContain("mock-1");
    await a.type(KEY.esc);
    await a.shows("Choose an agent");
    expect(a.r.lastFrame()).not.toContain("gpt-x");
  });
  test("typing a model name in the agent menu finds the model", async () => {
    const a = await app(two);
    await a.enter("/model");
    await a.shows("mock-b");
    await a.type("SONNET");
    expect(a.r.lastFrame()).toContain("sonnet-y");
    expect(a.r.lastFrame()).not.toContain("gpt-x");
    expect(a.r.lastFrame()!.split("type to filter")[0]).not.toContain("mock-1");
  });
  test("choosing a model of another agent switches agent and model", async () => {
    const a = await app(two);
    await a.enter("/model");
    await a.shows("mock-b");
    await a.type("b");
    await a.type(KEY.enter);
    await a.shows("gpt-x");
    await a.type("gpt");
    await a.type(KEY.enter);
    await waitFor(() => a.ctl.getState().session?.activeInstanceId === "mock-b");
    expect(a.ctl.getState().session?.activeModelId).toBe("gpt-x");
  });
});

describe("/login", () => {
  test("builds the sign-in command with the account folder of each agent", () => {
    const claude = signInCommand({ driverId: "claude", claudeConfigDir: "/acc/claude" }, "/bin/claude", { PATH: "x", ANTHROPIC_API_KEY: "k" });
    expect(claude?.argv).toEqual(["/bin/claude", "auth", "login"]);
    expect(claude?.env.CLAUDE_CONFIG_DIR).toBe("/acc/claude");
    expect(claude?.env.ANTHROPIC_API_KEY).toBeUndefined();
    const codex = signInCommand({ driverId: "codex", codexHome: "/acc/codex", env: { A: "1" } }, "/bin/codex", { PATH: "x" });
    expect(codex?.argv).toEqual(["/bin/codex", "login"]);
    expect(codex?.env).toMatchObject({ CODEX_HOME: "/acc/codex", A: "1", PATH: "x" });
    expect(signInCommand({ driverId: "mock" }, "/bin/m")).toBeUndefined();
  });

  test("the menu shows signed in and not signed in", async () => {
    const a = await app({ mocks: { "mock-b": { authReady: false } } });
    await a.enter("/login");
    await a.shows("signed in");
    await a.shows("not signed in");
    expect(a.r.lastFrame()).toContain("mock-a");
    expect(a.r.lastFrame()).toContain("mock-b");
  });
});

describe("composer during a turn", () => {
  test("Enter queues, Esc stops the turn and keeps the queue, /queue go sends it", async () => {
    const a = await app({ mocks: { "mock-a": { script: { holdUntilAbort: true } } } });
    await a.enter("one");
    await waitFor(() => !!a.ctl.getState().activeTurn);
    await a.enter("two");
    await a.shows("1. two");
    await a.type(KEY.esc);
    await waitFor(() => !a.ctl.getState().busy);
    await a.shows("Waiting for you");
    a.adapter("mock-a").script = { deltas: ["fine"] };
    await a.enter("/queue go");
    await waitFor(() => a.ctl.getState().queue.length === 0 && !a.ctl.getState().busy);
    expect(a.adapter("mock-a").received.map((x) => x.prompt)).toEqual(["one", "two"]);
  });
  test("Ctrl+S stores a draft and brings it back", async () => {
    const a = await app();
    await a.type("half a thought");
    await a.type(KEY.ctrlS);
    await a.shows("Draft stored");
    expect(a.config.preferences.get<string[]>("drafts")).toEqual(["half a thought"]);
    await a.type(KEY.ctrlS);
    await tick();
    expect(a.config.preferences.get<string[]>("drafts")).toEqual([]);
    await a.type(KEY.enter);
    await waitFor(() => a.adapter("mock-a").received.length === 1);
    expect(a.adapter("mock-a").received[0]!.prompt).toBe("half a thought");
  });
});

test("an unknown --agent is reported, not replaced silently", async () => {
  const t = makeApp();
  await t.ctl.init();
  const r = mount(<App controller={t.ctl} cwd="/tmp/proj" dataDir={tmp()} dbPath="/tmp/x.db" initial={{ agent: "typo" }} />);
  await waitFor(() => !!r.lastFrame()?.includes('Could not start with "typo"'), 3000);
});

describe("slash commands", () => {
  test("/access full needs a yes; no keeps the old level", async () => {
    const a = await app();
    const caps = await a.adapter("mock-a").getCapabilities();
    a.adapter("mock-a").getCapabilities = async () => ({ ...caps, accessLevels: ["ask", "edits", "full"], accessEnforcedBy: "roots" });
    await a.enter("/access full");
    await a.shows("the agent never asks");
    await a.type("n");
    await a.shows("Cancelled");
    expect(a.ctl.getState().session!.access).toBe("ask");
    await a.enter("/access full");
    await a.shows("the agent never asks");
    await a.type("y");
    await waitFor(() => a.ctl.getState().session!.access === "full");
    await a.enter("/access full default");
    await a.shows("cannot be the default");
    expect(a.ctl.defaultAccess).toBe("ask");
  });
  test("//name goes to the agent as its own command", async () => {
    const a = await app();
    await a.enter("//review now");
    await waitFor(() => a.adapter("mock-a").received.length === 1);
    expect(a.adapter("mock-a").received[0]).toMatchObject({ prompt: "/review now", rawCommand: true });
  });
  test("/new during work leaves the old session running; /open returns", async () => {
    const a = await app({ mocks: { "mock-a": { script: { deltas: ["busy text"], holdUntilAbort: true } } } });
    const id = a.ctl.getState().session!.id;
    await a.enter("long job");
    await a.shows("busy text");
    await a.enter("/new");
    await waitFor(() => a.pool.current !== a.ctl);
    expect(a.ctl.getState().busy).toBe(true);
    await a.shows("1 in background");
    await a.enter(`/open ${id.slice(0, 8)}`);
    await waitFor(() => a.pool.current === a.ctl);
    await a.shows("busy text");
    await a.type(KEY.esc);
    await waitFor(() => !a.ctl.getState().busy);
  });
  test("/worktree, /diff with a line comment, /commit, then /delete guards unsaved work", async () => {
    const dir = await repo();
    const a = await app({}, dir);
    await a.enter("/worktree feature");
    await a.shows("New session in its own folder");
    const s = a.pool.current.getState().session!;
    expect(s.homePath).toBe(dir);
    expect(s.projectPath).not.toBe(dir);
    writeFileSync(join(s.projectPath, "alpha.txt"), "one\ntwo\n");
    await a.enter("/diff");
    await a.shows("Uncommitted changes");
    await a.type("G");
    await a.type("c");
    await a.type("why this?");
    await a.type(KEY.enter);
    await a.type("q");
    await a.shows("alpha.txt:2: why this?");
    await a.type("\x03"); // clear the composer
    await a.enter("/commit add two");
    await a.shows("Commit 1 file");
    await a.type("y");
    await a.shows("Committed");
    writeFileSync(join(s.projectPath, "alpha.txt"), "unsaved\n");
    await a.enter("/delete");
    await a.shows("worktree");
    await a.type("y");
    await a.shows("anyway?");
    await a.type("n");
    await tick();
    expect(readFileSync(join(s.projectPath, "alpha.txt"), "utf8")).toBe("unsaved\n");
    expect(a.repos.sessions.get(s.id)).toBeDefined();
    expect(readFileSync(join(dir, "alpha.txt"), "utf8")).toBe("one\n");
  });
  test("/run asks once per version of roots.json", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "roots.json"), JSON.stringify({ commands: [{ name: "hi", run: "echo out-$((40+2))" }] }));
    const a = await app({}, dir);
    await a.enter("/run hi");
    await a.shows("defines these shell commands");
    expect(a.r.lastFrame()).not.toContain("out-42");
    await a.type("y");
    await a.shows("hi finished.");
    expect(a.r.lastFrame()).toContain("out-42");
    writeFileSync(join(dir, "roots.json"), JSON.stringify({ commands: [{ name: "hi", run: "echo changed" }] }));
    await a.enter("/run hi");
    await waitFor(() => (a.r.lastFrame()!.match(/defines these shell commands/g) ?? []).length >= 1 && a.r.lastFrame()!.includes("echo changed"));
    await a.type("n");
  });
  test("/compare starts each agent in its own worktree", async () => {
    const dir = await repo();
    const a = await app({}, dir);
    await a.enter("/compare mock-a,mock-b do it");
    await waitFor(() => a.mock.adapters.get("mock-b")?.received.length === 1 && a.adapter("mock-a").received.length === 1, 8000);
    const rows = a.repos.sessions.list({ project: dir }).filter((s) => s.homePath);
    expect(new Set(rows.map((s) => s.projectPath)).size).toBe(2);
    expect(a.pool.current).toBe(a.ctl);
    await a.pool.dispose();
  });
  test("/schedule add stores the rule; full access is not inherited", async () => {
    const a = await app();
    a.ctl.setAccess("full");
    await a.enter('/schedule add "daily 09:00" check the logs');
    await a.shows("Scheduled");
    expect(a.repos.schedules.list()[0]).toMatchObject({ prompt: "check the logs", rule: "daily 09:00", access: "ask", enabled: 1 });
  });
  test("/pr watch refuses full access", async () => {
    const a = await app();
    a.ctl.setAccess("full");
    await a.enter("/pr watch 7");
    await a.shows("cannot start work with full access");
    expect(a.config.preferences.get("prWatches")).toBeUndefined();
  });
  test("/side and /bring leave the main session alone and carry the answer", async () => {
    const a = await app();
    await a.enter("main question");
    await waitFor(() => a.ctl.getState().messages.some((m) => m.role === "assistant"));
    const id = a.ctl.getState().session!.id;
    const before = a.repos.messages.listBySession(id).length;
    await a.enter("/side what is this");
    await waitFor(() => a.pool.current.getState().session!.kind === "side" && !a.pool.current.getState().busy && a.adapter("mock-a").received.length === 2);
    await a.enter("/bring");
    await waitFor(() => a.pool.current.getState().session!.id === id);
    await a.shows("From a side session");
    expect(a.repos.messages.listBySession(id).length).toBe(before);
  });
  test("an unknown command says how to reach the agent", async () => {
    const a = await app();
    await a.enter("/nonsense");
    await a.shows("//nonsense");
    expect(a.adapter("mock-a").received.length).toBe(0);
  });
});

describe("question prompt", () => {
  const ask = (questions: any[]) => {
    let got: QuestionAnswers | null | undefined;
    const r = mount(<QuestionPrompt request={{ requestId: "q", questions } as any} onAnswer={(x) => { got = x; }} />);
    return { r, got: () => got };
  };
  test("single choice, then several with own text", async () => {
    const q = ask([{ id: "a", text: "Which?", options: [{ label: "X" }, { label: "Y" }] }, { id: "b", text: "Parts?", multiSelect: true, allowText: true, options: [{ label: "P" }, { label: "Q" }] }]);
    await tick();
    for (const k of [KEY.down, KEY.enter, " ", KEY.down, KEY.down, "own", KEY.enter]) { q.r.stdin.write(k); await tick(); }
    expect(q.got()).toEqual({ a: ["Y"], b: ["P", "own"] });
  });
  test("Esc dismisses; secret text is not shown", async () => {
    const q = ask([{ id: "a", text: "Key?", secret: true, options: [] }]);
    await tick();
    q.r.stdin.write("hunter2"); await tick();
    expect(q.r.lastFrame()).not.toContain("hunter2");
    q.r.stdin.write(KEY.esc); await tick(80);
    expect(q.got()).toBeNull();
  });
});

describe("diff view", () => {
  const patch = "diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n a\n--- b\n+++ c\n+d\n";
  test("line numbers follow the new file; content that looks like a header stays content", () => {
    expect(diffRows(patch).map((r) => [r.kind, r.line])).toEqual([["file", undefined], ["hunk", undefined], ["ctx", 1], ["del", 2], ["add", 2], ["add", 3]]);
    expect(patchFiles(patch)).toEqual([{ path: "x.ts", status: "modified", additions: 2, deletions: 1, binary: false }]);
  });
  test("control sequences in a diff are not sent to the terminal", () => {
    expect(diffRows("diff --git a/x b/x\n@@ -1 +1 @@\n+a\x1b]52;c;AAAA\x07b\n").at(-1)!.text).not.toContain("\x1b");
  });
  test("comments come back on close", async () => {
    let got: ReviewComment[] = [];
    const r = mount(<DiffView title="T" diff={{ files: patchFiles(patch), patch, truncated: false }} onClose={(c) => { got = c; }} />);
    await tick();
    for (const k of ["G", "c", "rename", KEY.enter, "q"]) { r.stdin.write(k); await tick(); }
    expect(got).toEqual([{ file: "x.ts", line: 3, text: "rename", code: "+d" }]);
    expect(commentsToPrompt(got)).toContain("x.ts:3: rename");
  });
});

describe("tasks server", () => {
  test("lists agents, refuses other sessions' tasks and unknown agents", async () => {
    const dbPath = tempDbPath();
    const t = makeApp({ dbPath });
    const parent = t.repos.sessions.create("/tmp", "parent", "mock-a");
    const foreign = t.repos.sessions.create("/tmp", "foreign", "mock-a");
    const input = new PassThrough();
    const lines: any[] = [];
    const done = serveTasks(parent.id, tmp(), dbPath, { input, write: (l) => lines.push(JSON.parse(l)) });
    const send = (id: number, method: string, params: object = {}) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    send(1, "initialize"); send(2, "tools/list");
    send(3, "tools/call", { name: "check_task", arguments: { task: foreign.id } });
    send(4, "tools/call", { name: "start_task", arguments: { agent: "nope", prompt: "x" } });
    send(5, "tools/call", { name: "start_task", arguments: { agent: "mock-b", prompt: " " } });
    await waitFor(() => lines.length === 5, 3000);
    const by = (id: number) => lines.find((l) => l.id === id).result;
    expect(by(1).serverInfo.name).toBe("roots");
    expect(by(2).tools.map((x: any) => x.name)).toEqual(["list_agents", "start_task", "check_task", "stop_task"]);
    for (const id of [3, 4, 5]) expect(by(id).isError).toBe(true);
    expect(t.repos.sessions.list({ children: true }).filter((s) => s.kind === "task")).toEqual([]);
    input.end();
    await done;
  });
});
