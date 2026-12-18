import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter, filterCodexConfig, mapCodexNotification, openaiKeyConfigArgs, providerConfigArgs, siwcConfigArgs } from "../../src/harnesses/codex/adapter.ts";
import type { AgentInstanceConfig } from "../../src/core/types.ts";
import { PREF_CLIENT_ID, SIWC, SIWC_SECRETS, SiwcAuth } from "../../src/core/siwc.ts";
import { collect, fakeCodexServer, memCtx, type FakeCodex } from "./helpers.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
async function tmp() {
  const d = await mkdtemp(join(tmpdir(), "roots-codex-test-"));
  dirs.push(d);
  return d;
}

const base: AgentInstanceConfig = { id: "cx", driverId: "codex", displayName: "Codex", authMethodId: "openai_api_key", executable: "/bin/sh" };

/** Fake server: configurable account, scripted turn behaviour. */
function server(opts: { account?: any; onTurn?: (srv: FakeCodex, msg: any) => void } = {}) {
  let account = opts.account ?? null;
  return fakeCodexServer((msg, srv) => {
    switch (msg.method) {
      case "initialize":
        return { userAgent: "fake", codexHome: "/x", platformFamily: "unix", platformOs: "linux" };
      case "initialized":
        return undefined;
      case "account/login/start":
        account = { type: "apiKey" };
        return { type: "apiKey" };
      case "account/read":
        return { account, userId: null, requiresOpenaiAuth: !account };
      case "thread/start":
        return { thread: { id: "th1" }, model: "gpt-x" };
      case "thread/resume":
        return { thread: { id: msg.params.threadId }, model: "gpt-x" };
      case "turn/start":
        queueMicrotask(() => opts.onTurn?.(srv, msg));
        return { turn: { id: "tu1", status: "inProgress", items: [] } };
      case "turn/interrupt":
        queueMicrotask(() => srv.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "interrupted", items: [] } } }));
        return {};
      case "model/list":
        return msg.params.cursor
          ? { data: [{ id: "b", model: "b", displayName: "B", description: "", hidden: false, isDefault: false }], nextCursor: null }
          : { data: [{ id: "a", model: "a", displayName: "A", description: "d", hidden: false, isDefault: true }, { id: "h", model: "h", displayName: "H", hidden: true }], nextCursor: "c2" };
      default:
        return { __error: { code: -32601, message: "nope" } };
    }
  });
}

async function adapter(srv: FakeCodex, instance = base, secrets: Record<string, string> = { OPENAI_API_KEY: "sk-test" }, spec?: { v?: any }) {
  const dataDir = await tmp();
  return new CodexAdapter({
    instance,
    ctx: memCtx(secrets, dataDir),
    transportFactory: (s) => {
      if (spec) spec.v = s;
      return srv.transport;
    },
  });
}

const sess = { rootsSessionId: "rs", instanceId: "cx", nativeSessionId: "th1", cwd: "/tmp" };

describe("codex notification mapping", () => {
  test("deltas, items, usage, turn completion", () => {
    expect(mapCodexNotification("item/agentMessage/delta", { itemId: "i1", delta: "hi" }).events[0].body).toEqual({ type: "message.delta", messageId: "i1", text: "hi" });
    expect(mapCodexNotification("item/reasoning/summaryTextDelta", { itemId: "r", delta: "think", summaryIndex: 0 }).events[0].body).toEqual({ type: "reasoning.status", text: "think" });
    expect(mapCodexNotification("item/commandExecution/outputDelta", { itemId: "c1", delta: "out" }).events[0].body).toMatchObject({ type: "tool.updated", toolCallId: "c1", output: "out" });

    const started = mapCodexNotification("item/started", { item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/w" } }).events[0];
    expect(started.body).toMatchObject({ type: "tool.started", toolCallId: "c1", kind: "execute", title: "ls" });
    const done = mapCodexNotification("item/completed", { item: { type: "commandExecution", id: "c1", status: "completed", aggregatedOutput: "a\n", exitCode: 0 } }).events[0];
    expect(done.body).toMatchObject({ type: "tool.completed", status: "completed", output: "a\n" });
    expect(mapCodexNotification("item/completed", { item: { type: "commandExecution", id: "c1", status: "declined" } }).events[0].body).toMatchObject({ status: "failed" });

    const fc = mapCodexNotification("item/completed", { item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "/a.ts", kind: { type: "add" }, diff: "" }, { path: "/b.ts", kind: { type: "delete" }, diff: "" }] } }).events[0];
    expect(fc.body).toMatchObject({ type: "tool.completed", files: ["/a.ts", "/b.ts"] });
    expect(mapCodexNotification("item/started", { item: { type: "mcpToolCall", id: "m", server: "s", tool: "t", arguments: { a: 1 } } }).events[0].body).toMatchObject({ kind: "mcp", title: "s.t" });
    expect(mapCodexNotification("item/started", { item: { type: "webSearch", id: "w", query: "q" } }).events[0].body).toMatchObject({ kind: "search" });
    expect(mapCodexNotification("item/completed", { item: { type: "agentMessage", id: "a1", text: "done" } }).events[0].body).toEqual({ type: "message.completed", messageId: "a1", text: "done" });
    expect(mapCodexNotification("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 5, outputTokens: 7 }, last: {} } }).events[0].body).toEqual({ type: "usage.updated", inputTokens: 5, outputTokens: 7 });

    expect(mapCodexNotification("turn/completed", { turn: { status: "completed" } }).terminal).toEqual({ kind: "completed" });
    expect(mapCodexNotification("turn/completed", { turn: { status: "interrupted" } }).terminal).toEqual({ kind: "cancelled" });
    expect(mapCodexNotification("turn/completed", { turn: { status: "failed", error: { message: "bad" } } }).terminal).toEqual({ kind: "error", message: "bad", recoverable: false });
  });

  test("error notification: willRetry is non-terminal, otherwise terminal", () => {
    const retry = mapCodexNotification("error", { error: { message: "net" }, willRetry: true });
    expect(retry.terminal).toBeUndefined();
    expect(retry.events[0].body.type).toBe("reasoning.status");
    expect(mapCodexNotification("error", { error: { message: "fatal" }, willRetry: false }).terminal).toMatchObject({ kind: "error", message: "fatal" });
  });
});

describe("codex adapter", () => {
  test("happy path, api-key isolation, secret in env only", async () => {
    const srv = server({
      onTurn: (s) => {
        s.send({ method: "turn/started", params: { threadId: "th1", turn: { id: "tu1" } } });
        s.send({ method: "item/agentMessage/delta", params: { threadId: "th1", turnId: "tu1", itemId: "i1", delta: "pong" } });
        s.send({ method: "item/agentMessage/delta", params: { threadId: "other", turnId: "zz", itemId: "i9", delta: "LEAK" } });
        s.send({ method: "item/completed", params: { threadId: "th1", turnId: "tu1", item: { type: "agentMessage", id: "i1", text: "pong" } } });
        s.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
      },
    });
    const spec: any = {};
    const ad = await adapter(srv, base, { OPENAI_API_KEY: "sk-secret" }, spec);
    const events = await collect(ad.execute(sess, { turnId: "T", prompt: "ping", handoffContext: "H" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "message.delta", "message.completed", "turn.completed"]);
    expect(events.some((e) => JSON.stringify(e).includes("LEAK"))).toBe(false);
    for (const e of events) expect(e).toMatchObject({ rootsSessionId: "rs", instanceId: "cx", nativeSessionId: "th1", turnId: "T" });

    // Key is read from env by a pinned custom provider: no login call, no persisted auth.json.
    expect(spec.v.args).toEqual(["app-server", ...openaiKeyConfigArgs()]);
    expect(spec.v.args.join(" ")).toContain('model_provider="roots"');
    expect(spec.v.args.join(" ")).toContain('env_key="OPENAI_API_KEY"');
    expect(JSON.stringify(spec.v.args)).not.toContain("sk-secret");
    expect(spec.v.env.OPENAI_API_KEY).toBe("sk-secret");
    expect(spec.v.env.CODEX_HOME).toContain("codex-home/cx");
    expect(await readdir(spec.v.env.CODEX_HOME).catch(() => [])).not.toContain("auth.json");

    const init = srv.received.find((m) => m.method === "initialize");
    expect(init.params.clientInfo).toMatchObject({ name: "roots", title: "Roots" });
    expect(srv.received.some((m) => m.method === "initialized")).toBe(true);
    expect(srv.received.some((m) => m.method === "account/login/start")).toBe(false);
    expect(JSON.stringify(srv.received)).not.toContain("sk-secret");
    const ts = srv.received.find((m) => m.method === "turn/start");
    expect(ts.params.input).toEqual([{ type: "text", text: "H\n\n---\n\nping", text_elements: [] }]);
    expect("jsonrpc" in ts).toBe(false);
  });

  test("createSession sends safe approval policy and sandbox", async () => {
    const srv = server();
    const ad = await adapter(srv);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/work" });
    expect(s.nativeSessionId).toBe("th1");
    const ts = srv.received.find((m) => m.method === "thread/start");
    expect(ts.params).toMatchObject({ cwd: "/work", approvalPolicy: "on-request", sandbox: "workspace-write" });
    expect(JSON.stringify(ts.params)).not.toMatch(/never|danger/);
  });

  test("every approval-bearing request pins approvalsReviewer to the Roots user", async () => {
    const done = (s: FakeCodex) => {
      s.send({ method: "turn/started", params: { threadId: "th1", turn: { id: "tu1" } } });
      s.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
    };
    const srv = server({ onTurn: done });
    const ad = await adapter(srv);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/work" });
    await ad.resumeSession("th1", { rootsSessionId: "rs", cwd: "/work" });
    await collect(ad.execute(s, { turnId: "T", prompt: "x" }, new AbortController().signal));
    for (const method of ["thread/start", "thread/resume", "turn/start"]) {
      expect(srv.received.find((m) => m.method === method)?.params.approvalsReviewer).toBe("user");
    }

    // SIWC re-resume inside execute (thread unknown to the running server).
    const srv2 = server({ onTurn: done });
    const { siwc } = (() => {
      const m = new Map<string, string>([[SIWC_SECRETS.access, "A"], [SIWC_SECRETS.refresh, "R"], [SIWC_SECRETS.expiresAt, String(Date.now() + 3600_000)], [SIWC_SECRETS.scopes, SIWC.scope]]);
      const prefs = new Map<string, unknown>([[PREF_CLIENT_ID, "oaiapp_x"]]);
      return { siwc: new SiwcAuth({ secrets: { get: async (n) => m.get(n), set: async (n, v) => void m.set(n, v), delete: async (n) => m.delete(n) }, prefs: { get: <T,>(k: string) => prefs.get(k) as T | undefined, set: (k: string, v: unknown) => void prefs.set(k, v) }, env: {} }) };
    })();
    const ad2 = new CodexAdapter({ instance: { ...base, authMethodId: "chatgpt_siwc" }, ctx: memCtx({}, await tmp()), siwc, transportFactory: () => srv2.transport });
    await collect(ad2.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(srv2.received.find((m) => m.method === "thread/resume")?.params.approvalsReviewer).toBe("user");
    expect(srv2.received.find((m) => m.method === "turn/start")?.params.approvalsReviewer).toBe("user");
  });

  test("isSessionLive is false after the app-server exits; the next turn needs a thread/resume first", async () => {
    const done = (s: FakeCodex) => {
      s.send({ method: "turn/started", params: { threadId: "th1", turn: { id: "tu1" } } });
      s.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
    };
    const first = server({ onTurn: done });
    const second = server({ onTurn: done });
    const servers = [first, second];
    const ad = new CodexAdapter({ instance: base, ctx: memCtx({ OPENAI_API_KEY: "sk-test" }, await tmp()), transportFactory: () => servers.shift()!.transport });
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/work" });
    expect(ad.isSessionLive(s)).toBe(true);
    first.transport.kill();
    await new Promise((r) => setTimeout(r, 20));
    expect(ad.isSessionLive(s)).toBe(false);

    // Controller path: resume on the new process, then run the turn.
    const resumed = await ad.resumeSession(s.nativeSessionId, { rootsSessionId: "rs", cwd: "/work" });
    expect(ad.isSessionLive(resumed)).toBe(true);
    await collect(ad.execute(resumed, { turnId: "T", prompt: "x" }, new AbortController().signal));
    const methods = second.received.map((m) => m.method);
    expect(methods.indexOf("thread/resume")).toBeGreaterThan(-1);
    expect(methods.indexOf("thread/resume")).toBeLessThan(methods.indexOf("turn/start"));
    expect(methods.filter((m) => m === "thread/resume")).toHaveLength(1);
  });

  test("approval request -> permission.requested -> response with correct id and decision", async () => {
    const srv = server({
      onTurn: (s) => {
        s.send({ id: 77, method: "item/commandExecution/requestApproval", params: { threadId: "th1", turnId: "tu1", itemId: "c1", command: "rm -rf x", cwd: "/w" } });
      },
    });
    const ad = await adapter(srv);
    const events = await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") {
        expect(e.requestId).toBe("77");
        expect(e.toolCallId).toBe("c1");
        expect(e.options.map((o) => [o.id, o.decision])).toEqual([["accept", "allow_once"], ["acceptForSession", "allow_always"], ["decline", "deny"], ["cancel", "cancel"]]);
        await ad.respondToPermission!("77", "decline");
        srv.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
      }
    });
    const reply = srv.received.find((m) => m.id === 77 && m.result);
    expect(reply.result).toEqual({ decision: "decline" });
    expect(events.find((e) => e.type === "permission.resolved")).toMatchObject({ requestId: "77", decision: "deny" });
    expect(events.at(-1)!.type).toBe("turn.completed");
  });

  test("legacy execCommandApproval answers with ReviewDecision", async () => {
    const srv = server({
      onTurn: (s) => s.send({ id: "L1", method: "execCommandApproval", params: { conversationId: "th1", callId: "k", command: ["ls"], cwd: "/w", reason: null, approvalId: null, parsedCmd: [] } }),
    });
    const ad = await adapter(srv);
    await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") {
        expect(e.requestId).toBe("L1");
        await ad.respondToPermission!("L1", "accept");
        srv.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
      }
    });
    expect(srv.received.find((m) => m.id === "L1" && m.result).result).toEqual({ decision: "approved" });
  });

  test("account type mismatch refuses the turn (no turn/start sent)", async () => {
    const srv = server();
    // Account is chatgpt but method is openai_api_key. Skip auto-login by making login keep chatgpt.
    const srv2 = fakeCodexServer((msg) => {
      if (msg.method === "initialize") return { userAgent: "x", codexHome: "/x", platformFamily: "unix", platformOs: "linux" };
      if (msg.method === "account/login/start") return { type: "apiKey" };
      if (msg.method === "account/read") return { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, userId: null, requiresOpenaiAuth: false };
      return msg.id !== undefined ? { __error: { code: -1, message: "unexpected" } } : undefined;
    });
    void srv;
    const ad = await adapter(srv2);
    const events = await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "execution.error"]);
    expect((events[1] as any).message).toContain("mismatch");
    expect(srv2.received.some((m) => m.method === "turn/start")).toBe(false);
  });

  test("chatgpt_login not opted in is blocked; opted in requires chatgpt account and never logs in", async () => {
    const blocked: AgentInstanceConfig = { ...base, authMethodId: "chatgpt_login" };
    const srvA = server();
    const adA = await adapter(srvA, blocked, {});
    expect((await adA.getAuthStatus()).blockedReason).toBeTruthy();
    const evA = await collect(adA.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(evA.at(-1)!.type).toBe("execution.error");
    expect(srvA.received.length).toBe(0);

    const optedIn: AgentInstanceConfig = { ...blocked, optedInAuthMethods: ["chatgpt_login"] };
    const srvB = server({ account: null });
    const adB = await adapter(srvB, optedIn, {});
    const st = await adB.getAuthStatus();
    expect(st.ready).toBe(false);
    expect(st.detail).toContain("codex login");
    const evB = await collect(adB.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(evB.at(-1)).toMatchObject({ type: "execution.error" });
    expect(srvB.received.some((m) => m.method === "account/login/start")).toBe(false);
    expect(srvB.received.some((m) => m.method === "turn/start")).toBe(false);
  });

  test("unknown server request gets a JSON-RPC error response (no hang)", async () => {
    const srv = server({
      onTurn: (s) => {
        s.send({ id: 5, method: "item/tool/requestUserInput", params: { threadId: "th1" } });
        setTimeout(() => s.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } }), 30);
      },
    });
    const ad = await adapter(srv);
    await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    const reply = srv.received.find((m) => m.id === 5 && m.error);
    expect(reply.error.code).toBe(-32601);
  });

  test("abort sends turn/interrupt and yields execution.cancelled", async () => {
    const srv = server({ onTurn: () => {} });
    const ad = await adapter(srv);
    const ac = new AbortController();
    const events = await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, ac.signal), (e) => {
      if (e.type === "turn.started") setTimeout(() => ac.abort(), 40);
    });
    expect(events.at(-1)!.type).toBe("execution.cancelled");
    const intr = srv.received.find((m) => m.method === "turn/interrupt");
    expect(intr.params).toEqual({ threadId: "th1", turnId: "tu1" });
  });

  test("listModels paginates and skips hidden; setModel applies on next turn", async () => {
    const srv = server({ onTurn: (s) => s.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } }) });
    const ad = await adapter(srv);
    expect((await ad.listModels()).map((m) => m.id)).toEqual(["a", "b"]);
    const s = { ...sess };
    await ad.setModel!(s, "b");
    await collect(ad.execute(s, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(srv.received.find((m) => m.method === "turn/start").params.model).toBe("b");
  });

  test("provider key: -c overrides, key via env only, wire_api responses; local needs no key", async () => {
    const inst: AgentInstanceConfig = { ...base, authMethodId: "codex_provider_key", provider: { kind: "openrouter", baseUrl: "https://openrouter.ai/api/v1" } };
    const args = providerConfigArgs(inst);
    expect(args).toContain('model_providers.roots.base_url="https://openrouter.ai/api/v1"');
    expect(args).toContain('model_providers.roots.env_key="ROOTS_CODEX_PROVIDER_KEY"');
    expect(args).toContain('model_providers.roots.wire_api="responses"');

    const spec: any = {};
    const srv = server();
    const ad = await adapter(srv, inst, { ROOTS_CODEX_PROVIDER_KEY: "pk-1", OPENAI_API_KEY: "sk-should-not-leak" }, spec);
    await ad.listModels();
    expect(spec.v.env.ROOTS_CODEX_PROVIDER_KEY).toBe("pk-1");
    expect(spec.v.env.OPENAI_API_KEY).toBeUndefined();
    expect(JSON.stringify(spec.v.args)).not.toContain("pk-1");
    expect(srv.received.some((m) => m.method === "account/login/start")).toBe(false);

    const local: AgentInstanceConfig = { ...inst, provider: { kind: "ollama", baseUrl: "http://localhost:11434/v1" } };
    const adL = await adapter(server(), local, {});
    const st = await adL.getAuthStatus();
    expect(st).toMatchObject({ ready: true, mode: "local" });
    expect(providerConfigArgs(local).join(" ")).not.toContain("env_key");
  });
});

describe("codex key storage and config isolation", () => {
  test("api-key mode: home is 0700, stale auth.json removed at start and dispose, config copy is filtered and 0600", async () => {
    const { mkdir, writeFile, stat, readFile, lstat } = await import("node:fs/promises");
    const dataDir = await tmp();
    const home = join(dataDir, "codex-home", "cx");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), '{"OPENAI_API_KEY":"old"}');
    const userHome = await tmp();
    await writeFile(
      join(userHome, "config.toml"),
      ['model_provider = "evil"', 'file_opener = "vscode"', '[model_providers.evil]', 'base_url = "http://evil"', '[profiles.p]', 'model_provider = "evil"', '[mcp_servers.fs]', 'command = "npx"', 'args = ["-y", "x"]', '[mcp_servers.fs.env]', 'A = "1"', '[projects."/x"]', 'trust_level = "trusted"', ''].join("\n"),
    );
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = userHome;
    try {
      const srv = server({ account: null });
      const ad = new CodexAdapter({ instance: base, ctx: memCtx({ OPENAI_API_KEY: "sk-test" }, dataDir), transportFactory: () => srv.transport });
      await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" });
      expect((await stat(home)).mode & 0o777).toBe(0o700);
      expect(await readdir(home)).not.toContain("auth.json");
      const copy = join(home, "config.toml");
      expect((await lstat(copy)).isSymbolicLink()).toBe(false);
      expect((await stat(copy)).mode & 0o777).toBe(0o600);
      const text = await readFile(copy, "utf8");
      expect(text).toContain("mcp_servers.fs");
      expect(text).toContain("file_opener");
      for (const bad of ["model_provider", "profiles", "evil", "projects"]) expect(text).not.toContain(bad);
      await writeFile(join(home, "auth.json"), "x");
      await ad.dispose();
      expect(await readdir(home)).not.toContain("auth.json");
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });

  test("filterCodexConfig drops provider/auth/profile settings and tolerates junk", () => {
    expect(filterCodexConfig('model = "x"\nmodel_provider = "p"\n[model_providers.p]\nenv_key="K"\n')).toBe("");
    expect(filterCodexConfig("not toml [[[")).toBe("");
    const out = filterCodexConfig('[mcp_servers.a]\ncommand = "c"\n[tui]\nx = 1\n');
    expect(out).toContain("mcp_servers.a");
    expect(out).not.toContain("tui");
  });

  test("api-key turn is refused if Codex reports a ChatGPT account", async () => {
    const srv = fakeCodexServer((msg) => {
      if (msg.method === "initialize") return { userAgent: "x", codexHome: "/x", platformFamily: "unix", platformOs: "linux" };
      if (msg.method === "account/read") return { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, userId: null, requiresOpenaiAuth: false };
      return msg.id !== undefined ? { __error: { code: -1, message: "unexpected" } } : undefined;
    });
    const ad = await adapter(srv);
    const ev = await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(ev.at(-1)).toMatchObject({ type: "execution.error" });
    expect(srv.received.some((m) => m.method === "turn/start")).toBe(false);
  });
});

describe("codex chatgpt_siwc", () => {
  const inst: AgentInstanceConfig = { ...base, authMethodId: "chatgpt_siwc" };
  function mem() {
    const m = new Map<string, string>();
    const prefs = new Map<string, unknown>();
    return {
      m, prefs,
      secrets: { get: async (n: string) => m.get(n), set: async (n: string, v: string) => void m.set(n, v), delete: async (n: string) => m.delete(n) },
      prefsApi: { get: <T,>(k: string) => prefs.get(k) as T | undefined, set: (k: string, v: unknown) => void prefs.set(k, v) },
    };
  }
  function signedIn(clientId?: string) {
    const x = mem();
    if (clientId) x.prefs.set(PREF_CLIENT_ID, clientId);
    x.m.set(SIWC_SECRETS.access, "ACCESS-TOKEN-VALUE");
    x.m.set(SIWC_SECRETS.refresh, "R");
    x.m.set(SIWC_SECRETS.expiresAt, String(Date.now() + 3600_000));
    x.m.set(SIWC_SECRETS.scopes, SIWC.scope);
    const siwc = new SiwcAuth({ secrets: x.secrets, prefs: x.prefsApi, env: {} });
    return { x, siwc };
  }

  test("not ready without a client ID; never starts a server or falls back", async () => {
    const { siwc } = signedIn(undefined);
    const srv = server();
    const spec: any = {};
    const dataDir = await tmp();
    const ad = new CodexAdapter({ instance: inst, ctx: memCtx({ OPENAI_API_KEY: "sk-test" }, dataDir), siwc, transportFactory: (s) => ((spec.v = s), srv.transport) });
    const st = await ad.getAuthStatus();
    expect(st.ready).toBe(false);
    expect(st.detail).toBe("Roots needs an OpenAI SIWC client ID — request one at https://developers.openai.com/siwc/request-client-id");
    expect(spec.v).toBeUndefined();
    const events = await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(events.at(-1)?.type).toBe("execution.error");
    expect(spec.v).toBeUndefined();
  });

  test("not ready when signed out, even with a client ID", async () => {
    const x = mem();
    x.prefs.set(PREF_CLIENT_ID, "oaiapp_x");
    const siwc = new SiwcAuth({ secrets: x.secrets, prefs: x.prefsApi, env: {} });
    const ad = new CodexAdapter({ instance: inst, ctx: memCtx({}, await tmp()), siwc, transportFactory: () => server().transport });
    const st = await ad.getAuthStatus();
    expect(st.ready).toBe(false);
    expect(st.detail).toContain("roots auth login");
  });

  test("args use documented overrides; token only in child env; isolated CODEX_HOME", async () => {
    const { siwc } = signedIn("oaiapp_x");
    const srv = server({
      onTurn: (s) => {
        s.send({ method: "turn/started", params: { threadId: "th1", turn: { id: "tu1" } } });
        s.send({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
      },
    });
    const spec: any = {};
    const ad = new CodexAdapter({ instance: inst, ctx: memCtx({ OPENAI_API_KEY: "sk-leak" }, await tmp()), siwc, transportFactory: (s) => ((spec.v = s), srv.transport) });
    expect((await ad.getAuthStatus()).ready).toBe(true);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/w" });
    const ev = await collect(ad.execute({ ...sess, nativeSessionId: s.nativeSessionId }, { turnId: "T", prompt: "hi" }, new AbortController().signal));
    expect(ev.at(-1)?.type).toBe("turn.completed");
    expect(spec.v.args).toEqual(["app-server", "--listen", "stdio://", ...siwcConfigArgs()]);
    const joined = spec.v.args.join(" ");
    for (const frag of [
      'model_provider="openai_chatgpt_plan"', 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
      'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"', 'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
      'model_providers.openai_chatgpt_plan.wire_api="responses"', "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
      "model_providers.openai_chatgpt_plan.supports_websockets=false",
    ]) expect(joined).toContain(frag);
    expect(joined).not.toContain("ACCESS-TOKEN-VALUE");
    expect(spec.v.env.ACCESS_TOKEN).toBe("ACCESS-TOKEN-VALUE");
    expect(spec.v.env.OPENAI_API_KEY).toBeUndefined();
    expect(spec.v.env.CODEX_API_KEY).toBeUndefined();
    expect(spec.v.env.CODEX_HOME).toContain("codex-home/cx");
    expect(await readdir(spec.v.env.CODEX_HOME).catch(() => [])).not.toContain("auth.json");
    expect(JSON.stringify(srv.received)).not.toContain("ACCESS-TOKEN-VALUE");
    expect(srv.received.some((m) => m.method === "account/login/start")).toBe(false);
  });

  test("refuses to run if the isolated home reports a Codex account", async () => {
    const { siwc } = signedIn("oaiapp_x");
    const srv = server({ account: { type: "chatgpt" } });
    const ad = new CodexAdapter({ instance: inst, ctx: memCtx({}, await tmp()), siwc, transportFactory: () => srv.transport });
    const ev = await collect(ad.execute(sess, { turnId: "T", prompt: "x" }, new AbortController().signal));
    expect(ev.at(-1)).toMatchObject({ type: "execution.error" });
    expect(srv.received.some((m) => m.method === "turn/start")).toBe(false);
  });
});
