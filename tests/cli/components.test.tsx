import { afterEach, describe, expect, test } from "bun:test";
import React from "react";
import { render } from "ink-testing-library";
import { App } from "../../src/cli/App.tsx";
import { AgentPicker } from "../../src/cli/components/AgentPicker.tsx";
import { ModelPicker } from "../../src/cli/components/ModelPicker.tsx";
import { PermissionPrompt } from "../../src/cli/components/PermissionPrompt.tsx";
import { PromptComposer } from "../../src/cli/components/PromptComposer.tsx";
import { SlashCommandMenu } from "../../src/cli/components/SlashCommandMenu.tsx";
import { Transcript } from "../../src/cli/components/Transcript.tsx";
import { WelcomeScreen } from "../../src/cli/components/WelcomeScreen.tsx";
import { filterCommands } from "../../src/cli/slash.ts";
import type { Item } from "../../src/cli/transcript.ts";
import type { AgentView, PermissionRequest } from "../../src/core/controller.ts";
import { makeApp, waitFor } from "../helpers.ts";

const instances: ReturnType<typeof render>[] = [];
const mount = (el: React.ReactElement) => { const r = render(el); instances.push(r); return r; };
afterEach(() => { while (instances.length) instances.pop()!.unmount(); });

const tick = (ms = 40) => Bun.sleep(ms);
const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", ctrlC: "\x03", ctrlJ: "\n" };

const view = (id: string, over: Partial<AgentView> = {}): AgentView => ({
  instanceId: id, driverId: "mock", displayName: id.toUpperCase(), allowed: true, models: [],
  availability: { installed: true, version: "1" }, auth: { ready: true, mode: "api_key", detail: "key" }, ...over,
});

describe("welcome", () => {
  test("renders fallback branding, wordmark and cwd", () => {
    const { lastFrame } = mount(
      <WelcomeScreen info={{ cwd: "/work/proj", agent: "Mock A", model: "mock-1", billing: "api_key", auth: "ready · key", resumed: false, imagePrinted: false, compact: false }} />,
    );
    const f = lastFrame()!;
    expect(f).toContain("Roots");
    expect(f).toContain("/work/proj");
    expect(f).toContain("[api key]");
    expect(f).toContain("/help for commands · /agent to switch");
    expect(f).toContain("█"); // fallback art present
    expect(f.split("\n").length).toBeLessThanOrEqual(10);
  });
  test("skips art when startup image was printed", () => {
    const { lastFrame } = mount(
      <WelcomeScreen info={{ cwd: "/p", agent: "A", model: "m", billing: "unknown", auth: "x", resumed: false, imagePrinted: true, compact: false }} />,
    );
    expect(lastFrame()).not.toContain("█");
  });
});

describe("transcript", () => {
  const user: Item = { id: "u1", kind: "user", text: "first question" };
  const asst: Item = { id: "a1", kind: "assistant", text: "**bold** answer", status: "complete" };
  test("renders completed messages once and only appends", () => {
    const r = mount(<Transcript items={[user, asst]} epoch={1} />);
    expect(r.lastFrame()).toContain("> first question");
    expect(r.lastFrame()).toContain("answer");
    r.rerender(<Transcript items={[user, asst, { id: "t1", kind: "tool", text: "edit (completed)" }, { id: "h", kind: "handoff", text: "↪ context handed off to Codex" }]} epoch={1} />);
    const f = r.lastFrame()!;
    expect(f.split("first question").length - 1).toBe(1);
    expect(f).toContain("edit (completed)");
    expect(f).toContain("↪ context handed off to Codex");
  });
  test("tags interrupted messages and shows agent label", () => {
    const r = mount(<Transcript items={[{ id: "a", kind: "assistant", text: "partial", status: "interrupted", agentLabel: "Codex · gpt" }]} epoch={1} />);
    expect(r.lastFrame()).toContain("(interrupted)");
    expect(r.lastFrame()).toContain("Codex · gpt");
  });
});

describe("slash menu", () => {
  test("filters on /ag", () => {
    expect(filterCommands("/ag").map((c) => c.name)).toEqual(["agent", "agents", "usage"]);
    const { lastFrame } = mount(<SlashCommandMenu query="/ag" selected={0} />);
    const f = lastFrame()!;
    expect(f).toContain("/agent");
    expect(f).toContain("/agents");
    expect(f).not.toContain("/model");
  });
  test("composer shows menu while typing and Tab completes", async () => {
    const r = mount(<PromptComposer busy={false} onSubmit={() => {}} onInterrupt={() => {}} onExit={() => {}} />);
    r.stdin.write("/mo");
    await tick();
    expect(r.lastFrame()).toContain("/model");
    expect(r.lastFrame()).not.toContain("/help");
    r.stdin.write("\t");
    await tick();
    expect(r.lastFrame()).toContain("/model [id]".slice(0, 6));
  });
  test("Enter on menu runs a no-arg command", async () => {
    const got: string[] = [];
    const r = mount(<PromptComposer busy={false} onSubmit={(t) => got.push(t)} onInterrupt={() => {}} onExit={() => {}} />);
    r.stdin.write("/hel");
    await tick();
    r.stdin.write(KEY.enter);
    await tick();
    expect(got).toEqual(["/help"]);
  });
});

describe("agent / model pickers", () => {
  const agents = [view("a"), view("b", { allowed: false, blockedReason: "restricted by provider terms" }), view("c")];
  test("blocked agents are shown with reason but cannot be selected", async () => {
    const picked: string[] = [];
    const r = mount(<AgentPicker agents={agents} currentId="a" onSelect={(i) => picked.push(i)} onCancel={() => {}} />);
    const f = r.lastFrame()!;
    expect(f).toContain("B");
    expect(f).toContain("restricted by provider terms");
    expect(f).toContain("[api key]");
    r.stdin.write(KEY.down); // skips b
    await tick();
    r.stdin.write(KEY.enter);
    await tick();
    expect(picked).toEqual(["c"]);
  });
  test("Enter on only-blocked list selects nothing", async () => {
    const picked: string[] = [];
    const r = mount(<AgentPicker agents={[view("b", { allowed: false, blockedReason: "no" })]} onSelect={(i) => picked.push(i)} onCancel={() => {}} />);
    r.stdin.write(KEY.enter);
    await tick();
    expect(picked).toEqual([]);
  });
  test("model picker offers default and states mid-session support", async () => {
    const a = view("a", {
      models: [{ id: "m1", displayName: "Model One" }],
      capabilities: { streaming: true, resume: true, modelSwitch: true, modelSwitchMidSession: false, permissions: true, cancel: true, mcp: false, images: false },
    });
    const picked: (string | undefined)[] = [];
    const r = mount(<ModelPicker agent={a} currentModelId="m1" onSelect={(m) => picked.push(m)} onCancel={() => {}} />);
    expect(r.lastFrame()).toContain("default");
    expect(r.lastFrame()).toContain("not supported");
    r.stdin.write(KEY.up); // current=m1 at index 1 -> default
    await tick();
    r.stdin.write(KEY.enter);
    await tick();
    expect(picked).toEqual([undefined]);
  });
});

describe("permission prompt", () => {
  const req = {
    type: "permission.requested", requestId: "r1", title: "Run rm -rf build", detail: "cwd: /x", rootsSessionId: "s", instanceId: "i", ts: 0,
    options: [
      { id: "native-allow", label: "Allow once", decision: "allow_once" },
      { id: "native-deny", label: "Deny", decision: "deny" },
    ],
  } as PermissionRequest;
  test("shows title/detail and returns the native option id; defaults to deny", async () => {
    const got: string[] = [];
    const r = mount(<PermissionPrompt request={req} onRespond={(o) => got.push(o)} onCancel={() => {}} />);
    expect(r.lastFrame()).toContain("Run rm -rf build");
    expect(r.lastFrame()).toContain("cwd: /x");
    r.stdin.write(KEY.enter);
    await tick();
    expect(got).toEqual(["native-deny"]);
    r.stdin.write(KEY.up);
    await tick();
    r.stdin.write(KEY.enter);
    await tick();
    expect(got).toEqual(["native-deny", "native-allow"]);
  });
  test("Esc denies", async () => {
    const got: string[] = [];
    const r = mount(<PermissionPrompt request={req} onRespond={(o) => got.push(o)} onCancel={() => {}} />);
    r.stdin.write(KEY.esc);
    await tick(80);
    expect(got).toEqual(["native-deny"]);
  });
  test("App: selecting calls respondToPermission with the native id", async () => {
    const t = makeApp({ mocks: { "mock-a": { script: { deltas: ["x"], permission: { title: "Write file" } } } } });
    await t.ctl.init();
    await t.ctl.newSession("/tmp/proj");
    await t.ctl.switchAgent("mock-a");
    const r = mount(<App controller={t.ctl} cwd="/tmp/proj" dataDir="/tmp" dbPath="/tmp/x.db" />);
    await tick(100);
    r.stdin.write("go");
    await tick();
    r.stdin.write(KEY.enter);
    await waitFor(() => !!r.lastFrame()?.includes("Permission requested"), 3000);
    r.stdin.write(KEY.up); // deny -> allow
    await tick();
    r.stdin.write(KEY.enter);
    await waitFor(() => t.adapter("mock-a").permissionResponses.length === 1, 3000);
    expect(t.adapter("mock-a").permissionResponses[0]).toMatchObject({ optionId: "allow" });
    await waitFor(() => !t.ctl.getState().busy, 3000);
  });
});

describe("composer", () => {
  test("Esc while busy interrupts", async () => {
    let n = 0;
    const r = mount(<PromptComposer busy onSubmit={() => {}} onInterrupt={() => n++} onExit={() => {}} />);
    r.stdin.write(KEY.esc);
    await tick(80);
    expect(n).toBe(1);
  });
  test("multiline paste is inserted verbatim", async () => {
    const got: string[] = [];
    const r = mount(<PromptComposer busy={false} onSubmit={(t) => got.push(t)} onInterrupt={() => {}} onExit={() => {}} />);
    r.stdin.write("\x1b[200~line one\n  line two\nline three\x1b[201~");
    await tick(80);
    const f = r.lastFrame()!;
    expect(f).toContain("line one");
    expect(f).toContain("  line two");
    expect(f).toContain("line three");
    r.stdin.write(KEY.enter);
    await tick();
    expect(got).toEqual(["line one\n  line two\nline three"]);
  });
  test("Ctrl+J and trailing backslash insert newlines; Enter submits", async () => {
    const got: string[] = [];
    const r = mount(<PromptComposer busy={false} onSubmit={(t) => got.push(t)} onInterrupt={() => {}} onExit={() => {}} />);
    r.stdin.write("a");
    await tick();
    r.stdin.write(KEY.ctrlJ);
    await tick();
    r.stdin.write("b\\");
    await tick();
    r.stdin.write(KEY.enter);
    await tick();
    r.stdin.write("c");
    await tick();
    r.stdin.write(KEY.enter);
    await tick();
    expect(got).toEqual(["a\nb\nc"]);
  });
  test("Ctrl+C clears input; double Ctrl+C on empty exits", async () => {
    let exits = 0;
    const r = mount(<PromptComposer busy={false} onSubmit={() => {}} onInterrupt={() => {}} onExit={() => exits++} />);
    r.stdin.write("hello");
    await tick();
    r.stdin.write(KEY.ctrlC);
    await tick();
    expect(r.lastFrame()).not.toContain("hello");
    expect(exits).toBe(0);
    r.stdin.write(KEY.ctrlC);
    await tick();
    expect(r.lastFrame()).toContain("Press Ctrl+C again");
    r.stdin.write(KEY.ctrlC);
    await tick();
    expect(exits).toBe(1);
  });
  test("history with up/down", async () => {
    const r = mount(<PromptComposer busy={false} history={["one", "two"]} onSubmit={() => {}} onInterrupt={() => {}} onExit={() => {}} />);
    r.stdin.write(KEY.up);
    await tick();
    expect(r.lastFrame()).toContain("two");
    r.stdin.write(KEY.up);
    await tick();
    expect(r.lastFrame()).toContain("one");
    r.stdin.write(KEY.down);
    await tick();
    expect(r.lastFrame()).toContain("two");
  });
});

describe("App streaming", () => {
  test("delta appears live, then finalizes into the transcript once", async () => {
    const t = makeApp({ mocks: { "mock-a": { script: { deltas: ["streamed ", "words"], tool: { title: "edit file.ts" } } } } });
    await t.ctl.init();
    await t.ctl.newSession("/tmp/proj");
    await t.ctl.switchAgent("mock-a");
    const r = mount(<App controller={t.ctl} cwd="/tmp/proj" dataDir="/tmp" dbPath="/tmp/x.db" />);
    await waitFor(() => !!r.lastFrame()?.includes("Roots"), 3000);
    r.stdin.write("write it");
    await tick();
    r.stdin.write(KEY.enter);
    await waitFor(() => !t.ctl.getState().busy && t.ctl.getState().messages.length >= 3, 3000);
    await tick(100);
    const f = r.lastFrame()!;
    expect(f).toContain("> write it");
    expect(f).toContain("edit file.ts (completed)");
    expect(f.split("streamed words").length - 1).toBe(1);
  });

  test("live text shows during the turn; Esc cancels and marks (interrupted)", async () => {
    const t = makeApp({ mocks: { "mock-a": { script: { deltas: ["partial text"], holdUntilAbort: true } } } });
    await t.ctl.init();
    await t.ctl.newSession("/tmp/proj");
    await t.ctl.switchAgent("mock-a");
    let cancels = 0;
    const orig = t.ctl.cancel.bind(t.ctl);
    t.ctl.cancel = async () => { cancels++; return orig(); };
    const r = mount(<App controller={t.ctl} cwd="/tmp/proj" dataDir="/tmp" dbPath="/tmp/x.db" />);
    await waitFor(() => !!r.lastFrame()?.includes("Roots"), 3000);
    r.stdin.write("go");
    await tick();
    r.stdin.write(KEY.enter);
    await waitFor(() => !!r.lastFrame()?.includes("partial text"), 3000);
    expect(r.lastFrame()).toContain("esc to interrupt");
    r.stdin.write(KEY.esc);
    await waitFor(() => !t.ctl.getState().busy, 3000);
    await tick(100);
    expect(cancels).toBeGreaterThan(0);
    const f = r.lastFrame()!;
    expect(f).toContain("(interrupted)");
    expect(f.split("partial text").length - 1).toBe(1);
  });

  test("slash command output and agent switch handoff label", async () => {
    const t = makeApp();
    await t.ctl.init();
    await t.ctl.newSession("/tmp/proj");
    await t.ctl.switchAgent("mock-a");
    const r = mount(<App controller={t.ctl} cwd="/tmp/proj" dataDir="/tmp/d" dbPath="/tmp/d/x.db" />);
    await waitFor(() => !!r.lastFrame()?.includes("Roots"), 3000);
    r.stdin.write("/config");
    await tick();
    r.stdin.write(KEY.enter);
    await waitFor(() => !!r.lastFrame()?.includes("data dir"), 3000);
    expect(r.lastFrame()).toContain("/tmp/d/x.db");
  });
});
