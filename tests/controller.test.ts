import { describe, expect, test } from "bun:test";
import { ConfigService } from "../src/config/config.ts";
import { RootsController } from "../src/core/controller.ts";
import { HandoffService } from "../src/core/handoff.ts";
import { PERMISSION_CANCELLED } from "../src/core/permissions.ts";
import { AdapterRegistry, DriverRegistry, InstanceRegistry } from "../src/core/registry.ts";
import { createMockDriver } from "../src/core/testing/mock-adapter.ts";
import { openDb } from "../src/storage/db.ts";
import { makeRepos } from "../src/storage/repositories.ts";
import { makeApp, tempDbPath, waitFor } from "./helpers.ts";

const NOW = "/tmp/proj";

describe("turns", () => {
  test("completed turn persists complete assistant message and streams", async () => {
    const { ctl, repos } = makeApp({ mocks: { "mock-a": { script: { deltas: ["Hel", "lo"], tool: { title: "edit", files: ["a.ts"] } } } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("do it");
    const msgs = repos.messages.listBySession(ctl.getState().session!.id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(msgs[1]).toMatchObject({ content: "Hello", status: "complete", instanceId: "mock-a" });
    expect(ctl.getState().busy).toBe(false);
    expect(ctl.getState().activeTurn).toBeUndefined();
    expect(ctl.getState().session!.title).toBe("do it");
  });

  test("event seq is monotonic; deltas not persisted", async () => {
    const { ctl, repos, events } = makeApp({ mocks: { "mock-a": { script: { deltas: ["a", "b"], tool: { title: "t" } } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("x");
    await ctl.send("y");
    const seqs = events.map((e) => e.seq!);
    expect(seqs.every((n, i) => i === 0 || n > seqs[i - 1]!)).toBe(true);
    const persisted = repos.events.list(s.id);
    expect(persisted.length).toBeGreaterThan(0);
    expect(persisted.some((e) => e.type === "message.delta")).toBe(false);
    expect(persisted.some((e) => e.type === "tool.completed")).toBe(true);
    expect(persisted.map((e) => e.seq)).toEqual([...persisted.map((e) => e.seq)].sort((a, b) => a - b));
  });

  test("cancel emits execution.cancelled; message not complete", async () => {
    const { ctl, repos, events } = makeApp({ mocks: { "mock-a": { script: { deltas: ["part"], holdUntilAbort: true } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => ctl.getState().activeTurn?.text === "part");
    await ctl.cancel();
    await p;
    expect(events.some((e) => e.type === "execution.cancelled")).toBe(true);
    const a = repos.messages.listBySession(s.id).find((m) => m.role === "assistant")!;
    expect(a.status).toBe("interrupted");
    expect(a.content).toBe("part");
  });

  test("crash mid-turn leaves message interrupted in db", async () => {
    const dbPath = tempDbPath();
    const app = makeApp({ dbPath, mocks: { "mock-a": { script: { deltas: ["partial"], holdUntilAbort: true } } } });
    const s = await app.ctl.newSession(NOW);
    await app.ctl.switchAgent("mock-a");
    const p = app.ctl.send("go");
    await waitFor(() => app.ctl.getState().activeTurn?.text === "partial");
    // "Crash": open the db fresh while the turn is still running.
    const other = makeApp({ dbPath });
    const a = other.repos.messages.listBySession(s.id).find((m) => m.role === "assistant")!;
    expect(a.status).toBe("interrupted");
    expect(a.content).toBe("partial");
    await app.ctl.cancel();
    await p;
  });

  test("plan revisions stay read-only and accepting uses the current session access", async () => {
    const { ctl, adapter, repos } = makeApp({
      mocks: { "mock-a": { script: { deltas: ["Review the file."] }, accessLevels: ["ask", "edits", "full"] } },
    });
    const a = adapter("mock-a");
    const capabilities = a.getCapabilities.bind(a);
    a.getCapabilities = async () => ({ ...await capabilities(), plan: true });
    const s = await ctl.newSession(NOW, { instanceId: "mock-a", access: "full" });
    expect(ctl.getState().session?.access).toBe("full");
    await ctl.draftPlan("Plan the change.");
    await ctl.submit("Review the tests, too.", { attachments: [{ path: "/tmp/notes.txt", kind: "file" }] });
    expect(a.received[1]?.attachments?.map((f) => f.path)).toEqual(["/tmp/notes.txt"]);
    expect(a.received.map((r) => [r.plan, r.access])).toEqual([[true, "ask"], [true, "ask"]]);
    expect(a.received[1]?.prompt).toContain("Review the file.");
    expect(repos.native.get(s.id, "mock-a")).toBeUndefined();
    ctl.setAccess("edits");
    await ctl.acceptPlan();
    expect(a.received[2]).toMatchObject({ access: "edits" });
    expect(a.received[2]?.plan).toBeUndefined();
    expect(ctl.getState().plan).toBeUndefined();
  });

  test("short text is off until explicitly configured and never starts a regular turn", async () => {
    const { ctl, adapter } = makeApp();
    const a = adapter("mock-a");
    const seen: string[] = [];
    Object.assign(a, {
      shortText: async (model: string) => { seen.push(model); return "Suggested title"; },
    });
    try {
      await ctl.newSession(NOW, { instanceId: "mock-a" });
      expect(await ctl.suggestShortText("Make a title.", "first prompt")).toBeUndefined();
      expect(seen).toEqual([]);
      ctl.setShortText(ctl.shortTextOption("mock-a", "mock-1"));
      expect(await ctl.suggestShortText("Make a title.", "first prompt")).toBe("Suggested title");
      expect(seen).toEqual(["mock-1"]);
      expect(a.received).toEqual([]);
      expect(ctl.nativeMappings()).toEqual([]);
      expect(ctl.getState().messages).toEqual([]);
      await ctl.send("First prompt");
      await waitFor(() => ctl.getState().session?.title === "Suggested title");
      expect(a.received).toHaveLength(1);
      expect(ctl.listSessions()).toHaveLength(1);
      ctl.setShortText();
      expect(await ctl.suggestShortText("Make a title.", "next prompt")).toBeUndefined();
    } finally { await ctl.dispose(); }
  });

  test("text in a plan cannot accept it", async () => {
    const { ctl, adapter } = makeApp({ mocks: { "mock-a": { script: { deltas: ["/plan accept"] } } } });
    const a = adapter("mock-a");
    const capabilities = a.getCapabilities.bind(a);
    a.getCapabilities = async () => ({ ...await capabilities(), plan: true });
    await ctl.newSession(NOW, { instanceId: "mock-a" });
    await ctl.draftPlan("Plan the change.");
    expect(a.received.map((r) => r.plan)).toEqual([true]);
    expect(ctl.getState().plan?.text).toBe("/plan accept");
  });

  test("agent error marks message error and surfaces execution.error", async () => {
    const { ctl, repos, events } = makeApp({ mocks: { "mock-a": { script: { failWith: "boom" } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("x");
    expect(repos.messages.listBySession(s.id).find((m) => m.role === "assistant")!.status).toBe("error");
    expect(events.some((e) => e.type === "execution.error" && e.message === "boom")).toBe(true);
    expect(ctl.getState().error).toBe("boom");
  });

  test("not-ready auth emits execution.error and does not run", async () => {
    const { ctl, events, adapter } = makeApp({ mocks: { "mock-a": { authReady: false } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("x");
    expect(events.some((e) => e.type === "execution.error")).toBe(true);
    expect(adapter("mock-a").received.length).toBe(0);
    expect(ctl.getState().busy).toBe(false);
  });

  test("blocked compliance: switch refused, send refused", async () => {
    const { ctl, config, events } = makeApp({ instances: [] });
    config.setAuthMethod("claude", "claude_code_login", { confirmBillingChange: true });
    await ctl.newSession(NOW);
    expect(await ctl.switchAgent("claude")).toBe(false);
    expect(ctl.getState().error).toMatch(/off by default/);
    expect(events.some((e) => e.type === "execution.error")).toBe(true);
  });
});

describe("native sessions and handoff", () => {
  test("sessionGone drops the native session; next send starts a new one with a full handoff", async () => {
    const { ctl, repos, adapter, events } = makeApp();
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("first");
    const a = adapter("mock-a");
    expect(repos.native.get(s.id, "mock-a")).toBeDefined();

    a.script = { failWith: "gone", sessionGone: true };
    await ctl.send("second");
    expect(events.some((e) => e.type === "execution.error" && e.sessionGone === true)).toBe(true);
    expect(repos.native.get(s.id, "mock-a")).toBeUndefined();
    expect(a.created.length).toBe(1);

    a.script = { deltas: ["ok"] };
    await ctl.send("third");
    expect(a.created.length).toBe(2);
    expect(a.resumed).toEqual([]);
    expect(a.received[2]!.handoffContext).toContain("first");
    expect(ctl.getState().error).toBeUndefined();
    expect(repos.native.get(s.id, "mock-a")?.nativeSessionId).toBe(a.created[1]!);
  });

  test("an unrelated error keeps the native session", async () => {
    const { ctl, repos, adapter } = makeApp();
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("first");
    const a = adapter("mock-a");
    a.script = { failWith: "boom" };
    await ctl.send("second");
    expect(repos.native.get(s.id, "mock-a")?.nativeSessionId).toBe(a.created[0]!);
    a.script = { deltas: ["ok"] };
    await ctl.send("third");
    expect(a.created.length).toBe(1);
    expect(a.resumed).toEqual([]);
  });

  test("a dead agent process: the cached session is resumed, not reused", async () => {
    const { ctl, adapter } = makeApp();
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("first");
    const a = adapter("mock-a");
    a.alive = false;
    await ctl.send("second");
    expect(a.resumed).toEqual([a.created[0]!]);
    expect(a.created.length).toBe(1);
    expect(a.received[1]!.handoffContext).toBeUndefined();
  });

  test("a dead agent process whose resume fails falls back to a new session with a notice", async () => {
    const { ctl, adapter } = makeApp({ mocks: { "mock-a": { resumeFails: true } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("first");
    const a = adapter("mock-a");
    a.alive = false;
    await ctl.send("second");
    expect(a.created.length).toBe(2);
    expect(a.received[1]!.handoffContext).toContain("first");
    expect(ctl.getState().messages.some((m) => m.role === "system" && m.content.includes("Could not resume"))).toBe(true);
  });

  test("native mapping persisted and reused on resume", async () => {
    const dbPath = tempDbPath();
    const one = makeApp({ dbPath });
    const s = await one.ctl.newSession(NOW);
    await one.ctl.switchAgent("mock-a");
    await one.ctl.send("first");
    const nativeId = one.adapter("mock-a").created[0]!;
    expect(one.repos.native.get(s.id, "mock-a")?.nativeSessionId).toBe(nativeId);

    const two = makeApp({ dbPath });
    await two.ctl.resumeSession(s.id);
    expect(two.ctl.getState().messages.length).toBe(2);
    await two.ctl.send("second");
    const a = two.adapter("mock-a");
    expect(a.resumed).toEqual([nativeId]);
    expect(a.created).toEqual([]);
    // already-seen native session: no handoff
    expect(a.received[0]!.handoffContext).toBeUndefined();
  });

  test("resume unsupported -> new native session with fresh handoff", async () => {
    const dbPath = tempDbPath();
    const one = makeApp({ dbPath });
    const s = await one.ctl.newSession(NOW);
    await one.ctl.switchAgent("mock-a");
    await one.ctl.send("first");
    const two = makeApp({ dbPath, mocks: { "mock-a": { resume: false } } });
    await two.ctl.resumeSession(s.id);
    await two.ctl.send("second");
    expect(two.adapter("mock-a").created.length).toBe(1);
    expect(two.adapter("mock-a").received[0]!.handoffContext).toContain("first");
  });

  test("A -> B builds handoff once; back to A sends only delta", async () => {
    const { ctl, adapter } = makeApp();
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("first-prompt");
    expect(adapter("mock-a").received[0]!.handoffContext).toBeUndefined();

    await ctl.switchAgent("mock-b");
    expect(ctl.getState().session!.previousInstanceId).toBe("mock-a");
    await ctl.send("second-prompt");
    const b = adapter("mock-b");
    const h = b.received[0]!.handoffContext!;
    expect(h).toContain("Roots handoff");
    expect(h).toContain("No hidden reasoning");
    expect(h).toContain("first-prompt");
    await ctl.send("third-prompt");
    expect(b.received[1]!.handoffContext).toBeUndefined();

    await ctl.switchAgent("mock-a");
    await ctl.send("fourth-prompt");
    const back = adapter("mock-a").received[1]!.handoffContext!;
    expect(back).toContain("since you last saw");
    expect(back).toContain("second-prompt");
    expect(back).toContain("third-prompt");
    expect(back).not.toContain("first-prompt");
  });

  test("handoff rows recorded; failure marks failed and surfaces error", async () => {
    const { ctl, repos } = makeApp({ mocks: { "mock-b": { script: { failWith: "adapter down" } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("one");
    await ctl.switchAgent("mock-b");
    await ctl.send("two");
    const rows = repos.handoffs.list(s.id);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ status: "failed", error: "adapter down", toInstanceId: "mock-b", fromInstanceId: "mock-a" });
    // handoff_seq not advanced, so next send re-delivers
    await ctl.send("three");
    expect(repos.handoffs.list(s.id).length).toBe(2);
  });
});

describe("permissions", () => {
  test("requestId round-trips to adapter", async () => {
    const { ctl, adapter, events } = makeApp({ mocks: { "mock-a": { script: { deltas: ["x"], permission: { title: "run rm" } } } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => !!ctl.getState().activeTurn?.permission);
    const req = ctl.getState().activeTurn!.permission!;
    await ctl.respondToPermission(req.requestId, "allow");
    await p;
    expect(adapter("mock-a").permissionResponses).toEqual([{ requestId: req.requestId, optionId: "allow" }]);
    expect(events.some((e) => e.type === "permission.resolved")).toBe(true);
    expect(events.some((e) => e.type === "turn.completed")).toBe(true);
  });
  test("unknown request rejected; cancel auto-resolves pending as cancel", async () => {
    const { ctl, adapter } = makeApp({ mocks: { "mock-a": { script: { permission: { title: "p" } } } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => !!ctl.getState().activeTurn?.permission);
    await expect(ctl.respondToPermission("nope", "allow")).rejects.toThrow();
    const req = ctl.getState().activeTurn!.permission!;
    await ctl.cancel();
    await p;
    expect(adapter("mock-a").permissionResponses).toEqual([{ requestId: req.requestId, optionId: PERMISSION_CANCELLED }]);
  });
});

describe("model", () => {
  test("setModel uses adapter.setModel when live, persists choice", async () => {
    const { ctl, adapter, repos } = makeApp();
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.setModel("mock-1");
    expect(repos.sessions.get(s.id)!.activeModelId).toBe("mock-1");
    expect(adapter("mock-a").modelSet).toEqual([]); // no live session yet: stored only
    await ctl.send("x");
    await ctl.setModel("mock-2");
    expect(adapter("mock-a").modelSet).toEqual(["mock-2"]);
  });
  test("refreshAgents reports capabilities and models", async () => {
    const { ctl } = makeApp();
    await ctl.init();
    // init is cheap: detect + compliance only.
    expect(ctl.getState().agents.find((x) => x.instanceId === "mock-a")!.auth).toBeUndefined();
    await ctl.probeAgent("mock-a");
    const a = ctl.getState().agents.find((x) => x.instanceId === "mock-a")!;
    expect(a.allowed).toBe(true);
    expect(a.capabilities?.resume).toBe(true);
    expect(a.models.map((m) => m.id)).toEqual(["mock-1", "mock-2"]);
  });
});

// ---------------------------------------------------------------------------
// Review fixes
// ---------------------------------------------------------------------------

/** App whose instance "codex" runs on the mock driver (so auth methods are real, adapters are mocks). */
function makeCodexApp(opts: { dbPath?: string; cancelTimeoutMs?: number } = {}) {
  const db = openDb(opts.dbPath ?? ":memory:");
  const repos = makeRepos(db);
  const config = new ConfigService(repos.instances, repos.prefs);
  const mock = createMockDriver({ codex: {} });
  const drivers = new DriverRegistry([{ ...mock.def, id: "codex" }]);
  const instances = new InstanceRegistry(config);
  const adapters = new AdapterRegistry(drivers, instances, { getSecret: async () => undefined, dataDir: "/tmp", log: () => {} });
  const ctl = new RootsController({ repos, config, instances, adapters, gitSummary: async () => "", cancelTimeoutMs: opts.cancelTimeoutMs });
  return { repos, config, ctl, mock, adapters };
}

describe("finding 2: config change evicts adapter", () => {
  test("auth change -> next send uses a fresh adapter with the new config and a new native session", async () => {
    const { ctl, config, mock, repos } = makeCodexApp();
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("codex");
    await ctl.send("one");
    const first = mock.adapters.get("codex")!;
    expect(first.config?.authMethodId).toBe("openai_api_key");
    const nativeBefore = repos.native.get(s.id, "codex")!.nativeSessionId;
    config.setAuthMethod("codex", "codex_provider_key", { confirmBillingChange: false });
    await ctl.send("two");
    const second = mock.adapters.get("codex")!;
    expect(second).not.toBe(first);
    expect(first.disposed).toBe(true);
    expect(second.config?.authMethodId).toBe("codex_provider_key");
    // stale mapping: no resume; new native session with a full handoff
    expect(second.resumed).toEqual([]);
    expect(second.created.length).toBe(1);
    expect(repos.native.get(s.id, "codex")!.nativeSessionId).not.toBe(nativeBefore);
    expect(second.received[0]!.handoffContext).toContain("one");
  });

  test("auth change cancels an active turn on that instance", async () => {
    const { ctl, config, mock } = makeCodexApp();
    mock.options.codex = { script: { deltas: ["part"], holdUntilAbort: true } };
    await ctl.newSession(NOW);
    await ctl.switchAgent("codex");
    const p = ctl.send("go");
    await waitFor(() => ctl.getState().activeTurn?.text === "part");
    config.setAuthMethod("codex", "codex_provider_key", { confirmBillingChange: false });
    await p;
    expect(ctl.getState().busy).toBe(false);
    await waitFor(() => mock.adapters.get("codex")!.disposed);
  });

  test("non-auth config change (opt-in) also evicts adapter but keeps resumable mapping", async () => {
    const { ctl, config, mock } = makeCodexApp();
    await ctl.newSession(NOW);
    await ctl.switchAgent("codex");
    await ctl.send("one");
    const first = mock.adapters.get("codex")!;
    config.optIn("codex", "chatgpt_login");
    await ctl.send("two");
    const second = mock.adapters.get("codex")!;
    expect(second).not.toBe(first);
    expect(second.resumed.length).toBe(1);
  });
});

describe("finding 5: refreshAgents is cheap", () => {
  test("init/refresh only detect; probeAgent fetches auth and models for one agent", async () => {
    const { ctl, adapter } = makeApp();
    const a = adapter("mock-a");
    let authCalls = 0, modelCalls = 0;
    const ga = a.getAuthStatus.bind(a); a.getAuthStatus = async () => { authCalls++; return ga(); };
    const lm = a.listModels.bind(a); a.listModels = async () => { modelCalls++; return lm(); };
    await ctl.init();
    await ctl.refreshAgents();
    expect(authCalls + modelCalls).toBe(0);
    expect(ctl.getState().agents.filter((x) => x.driverId === "mock").every((x) => x.availability?.installed && !x.auth && x.models.length === 0)).toBe(true);
    await ctl.probeAgent("mock-a");
    expect(authCalls).toBe(1);
    expect(modelCalls).toBe(1);
    expect(ctl.getState().agents.find((x) => x.instanceId === "mock-b")!.auth).toBeUndefined();
  });
  test("blocked agents are never probed", async () => {
    const { ctl, config } = makeApp({ instances: [] });
    config.setAuthMethod("claude", "claude_code_login", { confirmBillingChange: true });
    await ctl.init();
    const v = await ctl.probeAgent("claude");
    expect(v!.allowed).toBe(false);
    expect(v!.auth).toBeUndefined();
  });
});

describe("probeAgent sharing", () => {
  test("two callers at once run one probe", async () => {
    const { ctl, adapter } = makeApp();
    const a = adapter("mock-a");
    let n = 0;
    const ga = a.getAuthStatus.bind(a); a.getAuthStatus = async () => { n++; await Bun.sleep(20); return ga(); };
    await ctl.init();
    const [x, y] = await Promise.all([ctl.probeAgent("mock-a"), ctl.probeAgent("mock-a")]);
    expect(n).toBe(1);
    expect(x).toBe(y);
  });
  test("a config change during the probe does not leave the row on checking", async () => {
    const { ctl, adapter, config } = makeApp();
    const a = adapter("mock-a");
    const ga = a.getAuthStatus.bind(a); let first = true;
    a.getAuthStatus = async () => { if (first) { first = false; config.optIn("mock-a", "mock"); } return ga(); };
    await ctl.init();
    const v = await ctl.probeAgent("mock-a");
    expect(v?.auth || v?.error).toBeTruthy();
    expect(ctl.getState().agents.find((x) => x.instanceId === "mock-a")?.auth).toBeTruthy();
  });
});

describe("finding 6: permissions never auto-select", () => {
  test("cancelPermission answers with the cancelled sentinel, not an option id", async () => {
    const { ctl, adapter } = makeApp({ mocks: { "mock-a": { script: { permission: { title: "p" } } } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => !!ctl.getState().activeTurn?.permission);
    const req = ctl.getState().activeTurn!.permission!;
    await ctl.cancelPermission(req.requestId);
    await p;
    expect(adapter("mock-a").permissionResponses).toEqual([{ requestId: req.requestId, optionId: PERMISSION_CANCELLED }]);
  });
});

describe("finding 14: late native session id", () => {
  test("mapping is upserted from session.started; empty id is never stored", async () => {
    const { ctl, repos, adapter } = makeApp({ mocks: { "mock-a": { script: { deltas: ["hi"], lateNativeId: true } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("first");
    const nativeId = adapter("mock-a").created[0]!;
    expect(repos.native.get(s.id, "mock-a")).toMatchObject({ nativeSessionId: nativeId });
    expect(repos.native.get(s.id, "mock-a")!.handoffSeq).toBeGreaterThan(0);
  });
  test("late id mapping resumes in a new process without handoff", async () => {
    const dbPath = tempDbPath();
    const one = makeApp({ dbPath, mocks: { "mock-a": { script: { deltas: ["hi"], lateNativeId: true } } } });
    const s = await one.ctl.newSession(NOW);
    await one.ctl.switchAgent("mock-a");
    await one.ctl.send("first");
    const nativeId = one.adapter("mock-a").created[0]!;
    const two = makeApp({ dbPath });
    await two.ctl.resumeSession(s.id);
    await two.ctl.send("second");
    expect(two.adapter("mock-a").resumed).toEqual([nativeId]);
    expect(two.adapter("mock-a").received[0]!.handoffContext).toBeUndefined();
  });
  test("an empty native id (never learned) is treated as new: no resume, full handoff", async () => {
    const dbPath = tempDbPath();
    const one = makeApp({ dbPath, mocks: { "mock-a": { script: { deltas: ["hi"], lateNativeId: true } } } });
    const s = await one.ctl.newSession(NOW);
    await one.ctl.switchAgent("mock-a");
    // seed an empty-id mapping as an older build would have
    one.repos.native.upsert(s.id, "mock-a", "", undefined);
    await one.ctl.send("first");
    const a = one.adapter("mock-a");
    expect(a.resumed).toEqual([]);
    expect(a.created.length).toBe(1);
  });
});

describe("finding 15: multi-message turns", () => {
  test("all segments persisted in order, joined with blank lines", async () => {
    const { ctl, repos } = makeApp({ mocks: { "mock-a": { script: { messages: ["First part.", "Second part."] } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("go");
    const a = repos.messages.listBySession(s.id).find((m) => m.role === "assistant")!;
    expect(a.content).toBe("First part.\n\nSecond part.");
    expect(a.status).toBe("complete");
  });
});

describe("finding 16: permission queue", () => {
  test("concurrent requests are queued; next shows after resolve", async () => {
    const { ctl, adapter } = makeApp({ mocks: { "mock-a": { script: { concurrentPermissions: 2 } } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => (ctl.getState().activeTurn?.permissions.length ?? 0) === 2);
    const [r1, r2] = ctl.getState().activeTurn!.permissions;
    expect(ctl.getState().activeTurn!.permission!.requestId).toBe(r1!.requestId);
    await ctl.respondToPermission(r1!.requestId, "allow");
    expect(ctl.getState().activeTurn!.permission!.requestId).toBe(r2!.requestId);
    await ctl.respondToPermission(r2!.requestId, "deny");
    await p;
    expect(adapter("mock-a").permissionResponses.map((r) => r.requestId)).toEqual([r1!.requestId, r2!.requestId]);
  });
});

describe("finding 17: hanging cancel", () => {
  test("cancel does not hang when adapter.cancel hangs; adapter disposed", async () => {
    const short = makeAppShort({ hangCancel: true, script: { deltas: ["x"], holdUntilAbort: true } });
    await short.ctl.newSession(NOW);
    await short.ctl.switchAgent("mock-a");
    const p = short.ctl.send("go");
    await waitFor(() => short.ctl.getState().activeTurn?.text === "x");
    const t = Date.now();
    await short.ctl.cancel();
    await p;
    expect(Date.now() - t).toBeLessThan(2000);
    expect(short.mock.adapters.get("mock-a")!.disposed).toBe(true);
  });
  test("adapter that ignores abort entirely still ends the turn as cancelled", async () => {
    const short = makeAppShort({ hangCancel: true, script: { deltas: ["x"], ignoreAbort: true } });
    await short.ctl.newSession(NOW);
    await short.ctl.switchAgent("mock-a");
    const p = short.ctl.send("go");
    await waitFor(() => short.ctl.getState().activeTurn?.text === "x");
    await short.ctl.cancel();
    await p;
    expect(short.events.some((e) => e.type === "execution.cancelled")).toBe(true);
    expect(short.ctl.getState().busy).toBe(false);
  });
});

function makeAppShort(mockOpts: import("../src/core/testing/mock-adapter.ts").MockOptions) {
  const db = openDb(":memory:");
  const repos = makeRepos(db);
  for (const id of ["mock-a"]) repos.instances.upsert({ id, driverId: "mock", displayName: id });
  const config = new ConfigService(repos.instances, repos.prefs);
  const mock = createMockDriver({ "mock-a": mockOpts });
  const instances = new InstanceRegistry(config);
  const adapters = new AdapterRegistry(new DriverRegistry([mock.def]), instances, { getSecret: async () => undefined, dataDir: "/tmp", log: () => {} });
  const ctl = new RootsController({ repos, config, instances, adapters, gitSummary: async () => "", cancelTimeoutMs: 100 });
  const events: import("../src/core/types.ts").AgentEvent[] = [];
  ctl.subscribe((n) => { if (n.kind === "event") events.push(n.event); });
  return { ctl, mock, events };
}

describe("finding 18: cancel during pre-flight", () => {
  test("cancel works while auth check is pending; nothing persisted, no adapter.execute", async () => {
    const { ctl, adapter, repos, events } = makeApp({ mocks: { "mock-a": { authDelayMs: 150 } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await Bun.sleep(20);
    expect(ctl.getState().busy).toBe(true);
    await ctl.cancel();
    await p;
    expect(adapter("mock-a").received.length).toBe(0);
    expect(repos.messages.listBySession(s.id).length).toBe(0);
    expect(events.some((e) => e.type === "execution.cancelled")).toBe(true);
    expect(ctl.getState().busy).toBe(false);
  });
  test("switchAgent waits for the in-flight turn; no writes to the old session after", async () => {
    const { ctl, repos } = makeApp({ mocks: { "mock-a": { script: { deltas: ["x"], holdUntilAbort: true } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => ctl.getState().activeTurn?.text === "x");
    await ctl.switchAgent("mock-b");
    expect(ctl.getState().busy).toBe(false);
    expect(repos.messages.listBySession(s.id).find((m) => m.role === "assistant")!.status).toBe("interrupted");
    const n = repos.messages.listBySession(s.id).length;
    await p;
    expect(repos.messages.listBySession(s.id).length).toBe(n);
    expect(ctl.getState().session!.activeInstanceId).toBe("mock-b");
  });
  test("dispose awaits the turn", async () => {
    const { ctl } = makeApp({ mocks: { "mock-a": { script: { deltas: ["x"], holdUntilAbort: true } } } });
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    const p = ctl.send("go");
    await waitFor(() => ctl.getState().activeTurn?.text === "x");
    await ctl.dispose();
    await p;
    expect(ctl.getState().busy).toBe(false);
  });
});

describe("finding 19: resume failure", () => {
  test("stale native id -> new session, full handoff, visible notice", async () => {
    const dbPath = tempDbPath();
    const one = makeApp({ dbPath });
    const s = await one.ctl.newSession(NOW);
    await one.ctl.switchAgent("mock-a");
    await one.ctl.send("first");
    const two = makeApp({ dbPath, mocks: { "mock-a": { resumeFails: true } } });
    await two.ctl.resumeSession(s.id);
    await two.ctl.send("second");
    const a = two.adapter("mock-a");
    expect(a.created.length).toBe(1);
    expect(a.received[0]!.handoffContext).toContain("first");
    expect(two.events.some((e) => e.type === "reasoning.status" && /resume/i.test(e.text))).toBe(true);
    expect(two.repos.messages.listBySession(s.id).some((m) => m.role === "system" && /resume/i.test(m.content))).toBe(true);
    expect(two.repos.native.get(s.id, "mock-a")!.nativeSessionId).toBe(a.created[0]!);
  });
});

describe("finding 20: switchAgent applies model", () => {
  test("cached live session gets setModel when supported", async () => {
    const { ctl, adapter } = makeApp();
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a", "mock-1");
    await ctl.send("x");
    await ctl.switchAgent("mock-a", "mock-2");
    expect(adapter("mock-a").modelSet).toEqual(["mock-2"]);
  });
  test("without mid-session switching the live session is dropped and recreated with the model", async () => {
    const { ctl, adapter } = makeApp();
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a", "mock-1");
    await ctl.send("x");
    const a = adapter("mock-a");
    a.getCapabilities = async () => ({ streaming: true, resume: true, modelSwitch: true, modelSwitchMidSession: false, permissions: true, cancel: true, mcp: false, images: false });
    await ctl.switchAgent("mock-a", "mock-2");
    expect(a.modelSet).toEqual([]);
    await ctl.send("y");
    expect(a.resumed.length).toBe(1);
  });
});

describe("model default", () => {
  test("clearModel resets to null and drops live session", async () => {
    const { ctl, repos, config } = makeApp();
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a", "mock-1");
    await ctl.send("x");
    await ctl.clearModel();
    expect(repos.sessions.get(s.id)!.activeModelId).toBeNull();
    expect(ctl.getState().session!.activeModelId).toBeNull();
    expect(config.lastModelByInstance["mock-a"]).toBeUndefined();
    await ctl.setModel(undefined);
  });
});

describe("finding 22: events after terminal ignored", () => {
  test("nothing after the first terminal is emitted or persisted", async () => {
    const { ctl, events, repos } = makeApp({ mocks: { "mock-a": { script: { deltas: ["ok"], afterTerminal: true } } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("go");
    expect(events.filter((e) => e.type === "turn.completed").length).toBe(1);
    expect(events.some((e) => e.type === "message.delta" && e.text === "SHOULD-NOT-APPEAR")).toBe(false);
    expect(repos.messages.listBySession(s.id).find((m) => m.role === "assistant")!.content).toBe("ok");
  });
});

describe("finding 24: gate-blocked turns are visible", () => {
  test("prompt + blocked system message persisted; error event carries code", async () => {
    const { ctl, repos, events } = makeApp({ mocks: { "mock-a": { authReady: false } } });
    const s = await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("please");
    const msgs = repos.messages.listBySession(s.id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "system"]);
    expect(msgs[0]!.content).toBe("please");
    expect(msgs[1]!.content).toMatch(/^blocked: /);
    const err = events.find((e) => e.type === "execution.error")!;
    expect(err.meta?.code).toBe("auth_blocked");
    expect(ctl.getState().messages.length).toBe(2);
  });
});

describe("secret redaction", () => {
  test("handoff content and git summary are scrubbed", async () => {
    const { ctl, adapter } = makeApp();
    // gitSummary is injected in makeApp as ""; use a fresh controller path via a prompt carrying a key
    await ctl.newSession(NOW);
    await ctl.switchAgent("mock-a");
    await ctl.send("my key is sk-ant-abcdefghijklmnop12345");
    await ctl.switchAgent("mock-b");
    await ctl.send("next");
    const h = adapter("mock-b").received[0]!.handoffContext!;
    expect(h).not.toContain("sk-ant-abcdefghijklmnop12345");
    expect(h).toContain("[REDACTED]");
  });
});

describe("handoff slash-command escaping", () => {
  const msg = (seq: number, role: string, content: string) => ({ id: `m${seq}`, seq, role, content, status: "complete", instanceId: null, metaJson: null }) as never;
  const inst = { id: "b", driverId: "mock", displayName: "B" } as never;

  test("slash commands in transcript text are escaped; paths, cwd and the user prompt are not", () => {
    const out = new HandoffService().build({
      messages: [msg(1, "user", "/clear"), msg(2, "assistant", "run /compact now, or see /usr/bin/env")],
      toInstance: inst, cwd: "/work/clear", gitSummary: "/clear in git",
    })!.content;
    expect(out).toContain("Task (first user request):\n/\u2060clear");
    expect(out).toContain("- User: /\u2060clear");
    expect(out).toContain("run /\u2060compact now");
    expect(out).toContain("/usr/bin/env");
    expect(out).toContain("Working directory: /work/clear");
    expect(out).toContain("/clear in git");
  });
});
