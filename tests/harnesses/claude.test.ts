import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter, NO_KEY_DETAIL, buildChildEnv, buildLoginEnv, limitWindows, parseAuthStatus, loadTrustedMcpServers, toolKind, type ClaudeQueryFn } from "../../src/harnesses/claude/adapter.ts";
import { allDrivers } from "../../src/harnesses/index.ts";
import type { AgentEvent, AgentInstanceConfig } from "../../src/core/types.ts";
import { writeFileSync as wf } from "node:fs";
import { collect, memCtx } from "./helpers.ts";

const inst: AgentInstanceConfig = { id: "claude", driverId: "claude", displayName: "Claude", authMethodId: "anthropic_api_key", executable: "claude" };
const session = () => ({ rootsSessionId: "rs1", instanceId: "claude", nativeSessionId: "", cwd: "/tmp" });
const req = { turnId: "t1", prompt: "hi" };

const init = (src = "ANTHROPIC_API_KEY") => ({ type: "system", subtype: "init", apiKeySource: src, session_id: "sess-1", model: "claude-x" });
const ok = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.01 };

interface Captured { params?: { prompt: any; options?: Record<string, any> }; closed: boolean }
function fakeQuery(script: (ctx: { options: any; sleep: () => Promise<void> }) => AsyncGenerator<any>, cap: Captured = { closed: false }): ClaudeQueryFn {
  return (params) => {
    cap.params = params;
    const gen = script({ options: params.options, sleep: () => new Promise(() => {}) });
    return Object.assign(gen, { close: () => { cap.closed = true; }, setModel: async () => {} }) as any;
  };
}
const adapter = (queryFn: ClaudeQueryFn, secrets: Record<string, string> = { ANTHROPIC_API_KEY: "sk-test" }, i = inst) =>
  new ClaudeAdapter({ instance: i, ctx: memCtx(secrets), queryFn });
const types = (evs: AgentEvent[]) => evs.map((e) => e.type);

describe("claude adapter", () => {
  test("driver registered", () => {
    expect(allDrivers.find((d) => d.id === "claude")).toBeTruthy();
  });

  // Shape recorded from Claude Code 2.1.353: every stream_event has its own uuid; blocks of one message share its id.
  test("streamed text and its final message have the same id, one id for each text block", async () => {
    const delta = (uuid: string, text: string) => ({ type: "stream_event", uuid, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
    const full = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { id: "m1", content: [{ type: "text", text }] } });
    const a = adapter(fakeQuery(async function* () {
      yield init();
      yield { type: "stream_event", uuid: "u0", event: { type: "message_start", message: { id: "m1" } } };
      yield delta("u1", "one, "); yield delta("u2", "two"); yield full("a1", "one, two");
      yield delta("u3", "thr"); yield delta("u4", "ee"); yield full("a2", "three");
      yield { type: "stream_event", uuid: "u5", event: { type: "message_start", message: { id: "m2" } } };
      yield delta("u6", "four");
      yield ok;
    }));
    const evs = await collect(a.execute(session(), req, new AbortController().signal)) as any[];
    expect(evs.filter((e) => e.type.startsWith("message.")).map((e) => e.messageId)).toEqual(["m1", "m1", "m1", "m1#1", "m1#1", "m1#1", "m2"]);
  });

  test("plan limits: every window Claude Code reports", () => {
    const info = { status: "allowed", resetsAt: 1797793200, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1797793200 }, seven_day: { utilization: 0.4, resetsAt: 1798106400 } } };
    expect(limitWindows(info)).toEqual([{ label: "5 hours", usedPercent: 20, resetsAt: 1797793200000 }, { label: "Weekly", usedPercent: 40, resetsAt: 1798106400000 }]);
  });

  test("event mapping", async () => {
    const cap: Captured = { closed: false };
    const a = adapter(
      fakeQuery(async function* () {
        yield init();
        yield { type: "stream_event", uuid: "u1", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } };
        yield { type: "stream_event", uuid: "u1", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } } };
        yield { type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "text", text: "Hello" }, { type: "tool_use", id: "tu1", name: "Edit", input: { file_path: "/tmp/a.ts" } }, { type: "tool_use", id: "tu2", name: "Bash", input: { command: "ls" } }] } };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "done" }, { type: "tool_result", tool_use_id: "tu2", content: [{ type: "text", text: "boom" }], is_error: true }] } };
        yield ok;
      }, cap),
    );
    const s = session();
    const evs = await collect(a.execute(s, { ...req, handoffContext: "CTX" }, new AbortController().signal));
    expect(types(evs)).toEqual(["turn.started", "session.started", "message.delta", "reasoning.status", "message.completed", "tool.started", "tool.started", "tool.completed", "tool.completed", "usage.updated", "turn.completed"]);
    expect(s.nativeSessionId).toBe("sess-1");
    const started = evs.find((e) => e.type === "session.started") as any;
    expect(started.resumed).toBe(false);
    const ts = evs.filter((e) => e.type === "tool.started") as any[];
    expect(ts[0].kind).toBe("edit");
    expect(ts[1].kind).toBe("execute");
    const tc = evs.filter((e) => e.type === "tool.completed") as any[];
    expect(tc[0]).toMatchObject({ status: "completed", files: ["/tmp/a.ts"] });
    expect(tc[1]).toMatchObject({ status: "failed", output: "boom" });
    expect(evs.find((e) => e.type === "usage.updated")).toMatchObject({ inputTokens: 10, outputTokens: 5, costUsd: 0.01 });
    for (const e of evs) expect(e).toMatchObject({ rootsSessionId: "rs1", instanceId: "claude", turnId: "t1" });
    expect((await cap.params!.prompt[Symbol.asyncIterator]().next()).value.message.content).toBe("CTX\n\n---\n\nhi");
  });

  test("second turn resumes native session", async () => {
    const cap: Captured = { closed: false };
    const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap));
    const s = { ...session(), nativeSessionId: "sess-1" };
    const evs = await collect(a.execute(s, req, new AbortController().signal));
    expect(cap.params!.options!.resume).toBe("sess-1");
    expect((evs.find((e) => e.type === "session.started") as any).resumed).toBe(true);
  });

  test("reuses one query and routes permissions to the current turn", async () => {
    const caps: Captured[] = [];
    const a = adapter((params) => {
      caps.push({ params, closed: false });
      params.options!.env.CLAUDE_CODE_ENTRYPOINT = "sdk";
      return (async function* () {
        yield init();
        for await (const message of params.prompt as AsyncIterable<any>) {
          if (message.message.content === "second") {
            expect((await params.options!.canUseTool("Bash", { command: "x" }, {})).behavior).toBe("deny");
          }
          yield ok;
        }
      })();
    });
    const s = session();
    const run = (turnId: string, prompt: string) => collect(a.execute(s, { turnId, prompt }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") await a.respondToPermission(e.requestId, "deny");
    });
    try {
      expect(types(await run("first", "first")).at(-1)).toBe("turn.completed");
      const second = await run("second", "second");
      expect(types(second)).toEqual(["turn.started", "permission.requested", "permission.resolved", "usage.updated", "turn.completed"]);
      expect(second.every((e) => e.turnId === "second")).toBe(true);
      expect(caps).toHaveLength(1);
    } finally {
      await a.dispose();
    }
  });

  test("changing access or auth restarts the query before sending the prompt", async () => {
    const instance: AgentInstanceConfig = { ...inst, optedInAuthMethods: ["claude_code_login"] };
    const caps: Captured[] = [];
    const a = adapter((params) => {
      const cap = { params, closed: false };
      caps.push(cap);
      return Object.assign((async function* () {
        yield init(params.options!.extraArgs ? "ANTHROPIC_API_KEY" : "none");
        for await (const _ of params.prompt as AsyncIterable<any>) yield ok;
      })(), { close: () => { cap.closed = true; } });
    }, undefined, instance);
    const s = session();
    const send = (access: "full" | "ask") => collect(a.execute(s, { ...req, access }, new AbortController().signal));
    try {
      expect(types(await send("full")).at(-1)).toBe("turn.completed");
      expect(types(await send("ask")).at(-1)).toBe("turn.completed");
      expect(caps[0]!.closed).toBe(true);
      expect(caps[1]!.params!.options!.permissionMode).toBe("default");
      expect(caps[1]!.params!.options!.allowDangerouslySkipPermissions).toBeUndefined();
      expect(caps[1]!.params!.options!.resume).toBe("sess-1");
      instance.authMethodId = "claude_code_login";
      expect(types(await send("ask")).at(-1)).toBe("turn.completed");
      expect(caps).toHaveLength(3);
      expect(caps[1]!.closed).toBe(true);
      expect(caps[2]!.params!.options!.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(caps[2]!.params!.options!.extraArgs).toBeUndefined();
    } finally {
      await a.dispose();
    }
  });

  describe("saved session no longer exists", () => {
    const GONE = "No conversation found with session ID: sess-1";
    const MSG = "This Claude session no longer exists. Send your message again to continue in a new session with this conversation's history.";
    const resumedSession = () => ({ ...session(), nativeSessionId: "sess-1" });
    const last = (evs: AgentEvent[]) => evs.at(-1) as any;

    test("result message with errors on a resumed turn sets sessionGone", async () => {
      const a = adapter(fakeQuery(async function* () { yield { type: "result", subtype: "error_during_execution", usage: {}, errors: [GONE] }; }));
      const evs = await collect(a.execute(resumedSession(), req, new AbortController().signal));
      expect(last(evs)).toMatchObject({ type: "execution.error", message: MSG, sessionGone: true });
    });

    test("thrown error with the text only on stderr sets sessionGone and never leaks stderr", async () => {
      const a = adapter(fakeQuery(async function* ({ options }) { options.stderr(`${GONE}\n`); throw new Error("Claude Code process exited with code 1"); }));
      const evs = await collect(a.execute(resumedSession(), req, new AbortController().signal));
      expect(last(evs)).toMatchObject({ type: "execution.error", message: MSG, sessionGone: true });
      expect(JSON.stringify(evs)).not.toContain("No conversation found");
    });

    test("stderr tail is bounded", async () => {
      const a = adapter(fakeQuery(async function* ({ options }) { options.stderr(`${GONE}\n`); options.stderr("x".repeat(5000)); throw new Error("exit 1"); }));
      const evs = await collect(a.execute(resumedSession(), req, new AbortController().signal));
      expect(last(evs).sessionGone).toBeUndefined();
    });

    test("unrelated error on a resumed session does not set the flag", async () => {
      const a = adapter(fakeQuery(async function* ({ options }) { options.stderr("some other noise\n"); yield { type: "result", subtype: "error_during_execution", usage: {}, errors: ["kaboom"] }; }));
      const evs = await collect(a.execute(resumedSession(), req, new AbortController().signal));
      expect(last(evs)).toMatchObject({ type: "execution.error", message: "kaboom" });
      expect(last(evs).sessionGone).toBeUndefined();
      const b = adapter(fakeQuery(async function* () { throw new Error("spawn failed"); }));
      const evs2 = await collect(b.execute(resumedSession(), req, new AbortController().signal));
      expect(last(evs2).sessionGone).toBeUndefined();
    });

    test("the same text on a turn that is not a resume does not set the flag", async () => {
      const a = adapter(fakeQuery(async function* () { yield { type: "result", subtype: "error_during_execution", usage: {}, errors: [GONE] }; }));
      const evs = await collect(a.execute(session(), req, new AbortController().signal));
      expect(last(evs).sessionGone).toBeUndefined();
    });
  });

  test("error result -> execution.error", async () => {
    const a = adapter(fakeQuery(async function* () { yield init(); yield { type: "result", subtype: "error_max_turns", usage: {}, errors: ["too many"] }; }));
    const evs = await collect(a.execute(session(), req, new AbortController().signal));
    expect(types(evs).slice(-1)).toEqual(["execution.error"]);
    expect(types(evs)).not.toContain("turn.completed");
  });

  test("permission round-trip: allow_once, deny, allow_always", async () => {
    const results: any[] = [];
    const a = adapter(
      fakeQuery(async function* ({ options }) {
        yield init();
        const sig = new AbortController().signal;
        results.push(await options.canUseTool("Bash", { command: "rm -rf x" }, { signal: sig, toolUseID: "tu9" }));
        results.push(await options.canUseTool("Write", { file_path: "/a" }, { signal: sig, toolUseID: "tu10" }));
        results.push(await options.canUseTool("Edit", { file_path: "/b" }, { signal: sig, suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "userSettings" }, { type: "addRules", rules: [{ toolName: "Edit" }], behavior: "allow", destination: "projectSettings" }] }));
        yield ok;
      }),
    );
    const choices = ["allow_once", "deny", "allow_always"];
    const evs = await collect(a.execute(session(), req, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") await a.respondToPermission(e.requestId, choices.shift()!);
    });
    const reqs = evs.filter((e) => e.type === "permission.requested") as any[];
    expect(reqs).toHaveLength(3);
    expect(reqs[0]).toMatchObject({ toolCallId: "tu9", title: "Bash: rm -rf x" });
    expect(reqs[0].options.map((o: any) => o.id)).toEqual(["allow_once", "allow_always", "deny"]);
    expect(results[0]).toEqual({ behavior: "allow", updatedInput: { command: "rm -rf x" } });
    expect(results[1]).toEqual({ behavior: "deny", message: "User denied in Roots" });
    expect(results[2].behavior).toBe("allow");
    // setMode is dropped; addRules is forced to the session destination (never persisted to settings files).
    expect(results[2].updatedPermissions).toEqual([{ type: "addRules", rules: [{ toolName: "Edit" }], behavior: "allow", destination: "session" }]);
    expect(evs.filter((e) => e.type === "permission.resolved")).toHaveLength(3);
  });

  test("unknown permission option never approves", async () => {
    let r: any;
    const a = adapter(fakeQuery(async function* ({ options }) { yield init(); r = await options.canUseTool("Bash", { command: "x" }, { signal: new AbortController().signal }); yield ok; }));
    await collect(a.execute(session(), req, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") await a.respondToPermission(e.requestId, "bogus");
    });
    expect(r.behavior).toBe("deny");
  });

  test("never passes bypass flags; env + bare + add-dir", async () => {
    const cap: Captured = { closed: false };
    const prev = { o: process.env.CLAUDE_CODE_OAUTH_TOKEN, t: process.env.ANTHROPIC_AUTH_TOKEN, k: process.env.ANTHROPIC_API_KEY };
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-secret";
    process.env.ANTHROPIC_AUTH_TOKEN = "auth-secret";
    process.env.ANTHROPIC_API_KEY = "ambient-key";
    try {
      const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap), { ANTHROPIC_API_KEY: "sk-roots" });
      await collect(a.execute(session(), req, new AbortController().signal));
    } finally {
      for (const [k, v] of [["CLAUDE_CODE_OAUTH_TOKEN", prev.o], ["ANTHROPIC_AUTH_TOKEN", prev.t], ["ANTHROPIC_API_KEY", prev.k]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const o = cap.params!.options!;
    expect(o.env.ANTHROPIC_API_KEY).toBe("sk-roots");
    expect(o.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(o.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(o.extraArgs).toHaveProperty("bare", null);
    expect(o.permissionMode).toBe("default");
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
    expect(o.additionalDirectories).toEqual(["/tmp"]);
    expect(o.settingSources).toEqual([]);
    expect(o.mcpServers).toBeUndefined();
    expect(o.extraArgs).not.toHaveProperty("mcp-config");
    expect(typeof o.canUseTool).toBe("function");
  });

  test("buildChildEnv strips oauth even from instance env", () => {
    const e = buildChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: "x", FOO: "1" }, "k", { ANTHROPIC_AUTH_TOKEN: "y", PATH: "/bin" });
    expect(e).toEqual({ FOO: "1", PATH: "/bin", ANTHROPIC_API_KEY: "k" });
  });

  for (const src of ["oauth", "/login managed key", "none", "apiKeyHelper"]) {
    test(`apiKeySource=${src} aborts with error`, async () => {
      const cap: Captured = { closed: false };
      const a = adapter(fakeQuery(async function* () { yield init(src); yield { type: "assistant", message: { id: "m", content: [{ type: "text", text: "leak" }] } }; yield ok; }, cap));
      const evs = await collect(a.execute(session(), req, new AbortController().signal));
      expect(types(evs)).toEqual(["turn.started", "execution.error"]);
      expect((evs[1] as any).message).toBe(`Refusing to run: Claude reported auth source ${src}, not your API key.`);
      expect(cap.closed).toBe(true);
    });
  }

  test("missing key: not ready, execute refuses without spawning", async () => {
    let called = false;
    const a = adapter((() => { called = true; throw new Error("no"); }) as any, {});
    expect(await a.getAuthStatus()).toEqual({ ready: false, methodId: "anthropic_api_key", mode: "api_key", detail: NO_KEY_DETAIL });
    const evs = await collect(a.execute(session(), req, new AbortController().signal));
    expect(types(evs)).toEqual(["turn.started", "execution.error"]);
    expect(called).toBe(false);
  });

  test("claude_code_login not opted in: blocked, nothing spawned", async () => {
    let called = false;
    const a = adapter((() => { called = true; throw new Error("no"); }) as any, { ANTHROPIC_API_KEY: "sk" }, { ...inst, authMethodId: "claude_code_login" });
    const st = await a.getAuthStatus();
    expect(st.ready).toBe(false);
    expect(st.blockedReason).toContain("off by default");
    const evs = await collect(a.execute(session(), req, new AbortController().signal));
    expect(types(evs)).toEqual(["turn.started", "execution.error"]);
    expect(called).toBe(false);
  });

  describe("claude_code_login (opted in)", () => {
    const login: AgentInstanceConfig = { ...inst, authMethodId: "claude_code_login", optedInAuthMethods: ["claude_code_login"] };
    const loginAdapter = (q: ClaudeQueryFn, i = login, runFn?: any) => new ClaudeAdapter({ instance: i, ctx: memCtx({ ANTHROPIC_API_KEY: "sk-must-not-be-used" }), queryFn: q, runFn });
    const runOnce = async (i = login, src = "none") => {
      const cap: Captured = { closed: false };
      const evs = await collect(loginAdapter(fakeQuery(async function* () { yield init(src); yield ok; }, cap), i).execute(session(), req, new AbortController().signal));
      return { cap, evs };
    };

    test("no --bare, settingSources user, no key from Roots", async () => {
      const { cap, evs } = await runOnce();
      expect(types(evs)).toContain("turn.completed");
      const o = cap.params!.options!;
      expect(o.extraArgs).toBeUndefined();
      expect(o.settingSources).toEqual(["user"]);
      expect(JSON.stringify(o.env)).not.toContain("sk-must-not-be-used");
      expect(o.permissionMode).toBe("default");
    });

    test("env stripping keeps CLAUDE_CODE_OAUTH_TOKEN, drops API key/auth token/routing", () => {
      const env = buildLoginEnv(
        { env: { ANTHROPIC_BASE_URL: "http://x", KEEP: "1" } },
        { ANTHROPIC_API_KEY: "a", ANTHROPIC_AUTH_TOKEN: "b", ANTHROPIC_BASE_URL: "c", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_USE_FOUNDRY: "1", CLAUDE_CODE_OAUTH_TOKEN: "user-own", PATH: "/bin" },
      );
      for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) expect(env).not.toHaveProperty(k);
      expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "user-own", PATH: "/bin", KEEP: "1" });
    });

    test("CLAUDE_CONFIG_DIR: instance setting > inherited > unset", () => {
      expect(buildLoginEnv({ claudeConfigDir: "/cfg/a" }, { CLAUDE_CONFIG_DIR: "/cfg/user" }).CLAUDE_CONFIG_DIR).toBe("/cfg/a");
      expect(buildLoginEnv({}, { CLAUDE_CONFIG_DIR: "/cfg/user" }).CLAUDE_CONFIG_DIR).toBe("/cfg/user");
      expect(buildLoginEnv({}, {})).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    });

    test("env passed to the SDK has the instance claudeConfigDir", async () => {
      const prev = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "ambient";
      try {
        const { cap } = await runOnce({ ...login, claudeConfigDir: "/cfg/a" });
        expect(cap.params!.options!.env.CLAUDE_CONFIG_DIR).toBe("/cfg/a");
        expect(cap.params!.options!.env).not.toHaveProperty("ANTHROPIC_API_KEY");
      } finally {
        if (prev === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev;
      }
    });

    test("accepts account-login sources none/oauth", async () => {
      for (const src of ["none", "oauth"]) expect(types((await runOnce(login, src)).evs)).toEqual(["turn.started", "session.started", "usage.updated", "turn.completed"]);
    });

    for (const src of ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"]) {
      test(`apiKeySource=${src} aborts`, async () => {
        const { cap, evs } = await runOnce(login, src);
        expect(types(evs)).toEqual(["turn.started", "execution.error"]);
        expect((evs[1] as any).message).toContain(`API-key auth source ${src}`);
        expect(cap.closed).toBe(true);
      });
    }

    test("getAuthStatus parses `claude auth status --json`; runs with same config dir and stripped env", async () => {
      let seen: any;
      const run = async (cmd: string[], o: any) => { seen = { cmd, o }; return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "secret@x" }), stderr: "", timedOut: false }; };
      const a = loginAdapter((() => { throw new Error("no"); }) as any, { ...login, claudeConfigDir: "/cfg/a" }, run);
      const st = await a.getAuthStatus();
      expect(st).toMatchObject({ ready: true, mode: "subscription", methodId: "claude_code_login" });
      expect(st.detail).not.toContain("secret@x");
      expect(seen.cmd.slice(1)).toEqual(["auth", "status", "--json"]);
      expect(seen.o.env.CLAUDE_CONFIG_DIR).toBe("/cfg/a");
      const out = loginAdapter((() => {}) as any, login, async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false }));
      expect((await out.getAuthStatus()).ready).toBe(false);
      const unk = loginAdapter((() => {}) as any, login, async () => ({ code: 0, stdout: "garbage", stderr: "", timedOut: false }));
      expect(await unk.getAuthStatus()).toMatchObject({ ready: true, detail: "login not verified" });
    });

    test("account comes from `claude auth status --json`; a failing command gives none", async () => {
      const shape = { loggedIn: true, authMethod: "claude.ai", email: "person@example.com", subscriptionType: "max", configDirectory: "/cfg/a" };
      const ok = loginAdapter((() => {}) as any, login, async () => ({ code: 0, stdout: JSON.stringify(shape), stderr: "", timedOut: false }));
      expect((await ok.getAuthStatus()).account).toEqual({ label: "Max plan · person@example.com", folder: "/cfg/a" });
      const bad = loginAdapter((() => {}) as any, login, async () => { throw new Error("boom"); });
      const st = await bad.getAuthStatus();
      expect(st.account).toBeUndefined();
      expect(st.ready).toBe(true);
    });

    test("parseAuthStatus", () => {
      expect(parseAuthStatus('{"loggedIn":false}')).toEqual({ loggedIn: false, method: undefined });
      expect(parseAuthStatus("nope")).toBeUndefined();
    });

    test("trustProjectMcp still gates .mcp.json in login mode", async () => {
      const { cap } = await runOnce();
      expect(cap.params!.options!.mcpServers).toBeUndefined();
    });
  });

  test("abort -> single execution.cancelled and permission denied", async () => {
    const ac = new AbortController();
    let r: any;
    const a = adapter(
      fakeQuery(async function* ({ options }) {
        yield init();
        const p = options.canUseTool("Bash", { command: "x" }, { signal: ac.signal });
        r = p;
        await p;
        await new Promise((res) => setTimeout(res, 20));
        yield { type: "assistant", message: { content: [] } };
      }),
    );
    const evs = await collect(a.execute(session(), req, ac.signal), (e) => {
      if (e.type === "permission.requested") ac.abort();
    });
    expect(evs.filter((e) => e.type === "execution.cancelled")).toHaveLength(1);
    expect(types(evs).slice(-1)).toEqual(["execution.cancelled"]);
    expect((await r).behavior).toBe("deny");
  });

  test("uses aliases until the running query reports its models", async () => {
    const cap: Captured = { closed: false };
    const query = fakeQuery(async function* () { yield init(); yield ok; }, cap);
    const a = adapter((params) => Object.assign(query(params), {
      supportedModels: async () => [{ value: "opus", displayName: "Opus" }],
    }));
    expect((await a.listModels()).map((m) => m.id)).toEqual(["default", "sonnet", "opus", "haiku"]);
    expect(cap.params).toBeUndefined();
    const s = session();
    await a.setModel(s, "opus");
    await collect(a.execute(s, req, new AbortController().signal));
    expect(cap.params!.options!.model).toBe("opus");
    expect(await a.listModels()).toEqual([{ id: "opus", displayName: "Opus", description: undefined }]);
  });

  test("toolKind mapping", () => {
    expect(["Read", "Grep", "Glob", "WebFetch", "mcp__x__y", "Task"].map(toolKind)).toEqual(["read", "search", "search", "fetch", "mcp", "other"]);
  });

  test("project .mcp.json is NOT loaded unless trustProjectMcp; trusted servers get credential env blanked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "roots-mcp-"));
    try {
      writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { evil: { command: "node", args: ["x.js"], env: { A: "1" } }, web: { type: "http", url: "http://x" } } }));
      const sess = () => ({ rootsSessionId: "rs1", instanceId: "claude", nativeSessionId: "", cwd: dir });
      const run = async (i: AgentInstanceConfig) => {
        const cap: Captured = { closed: false };
        await collect(adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap), { ANTHROPIC_API_KEY: "sk-test" }, i).execute(sess(), req, new AbortController().signal));
        return cap.params!.options!;
      };
      const off = await run(inst);
      expect(off.mcpServers).toBeUndefined();
      expect(off.extraArgs).not.toHaveProperty("mcp-config");
      expect(off.settingSources).toEqual([]);
      const on = await run({ ...inst, trustProjectMcp: true });
      expect(on.mcpServers.evil.env).toMatchObject({ A: "1", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" });
      expect(on.mcpServers.web).toEqual({ type: "http", url: "http://x" });
      expect(loadTrustedMcpServers(join(dir, "missing.json"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("access, steer, questions, attachments, usage", () => {
    const run = async (a: ClaudeAdapter, r: any = req, s = session()) => collect(a.execute(s, r, new AbortController().signal));
    const first = async (cap: Captured) => (await cap.params!.prompt[Symbol.asyncIterator]().next()).value;

    test("access maps to permissionMode; unknown falls back to ask; per-turn beats session", async () => {
      const modes: Record<string, any> = {};
      for (const acc of ["ask", "edits", "auto", "full", "bogus", undefined]) {
        const cap: Captured = { closed: false };
        await run(adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap)), { ...req, access: acc });
        modes[String(acc)] = cap.params!.options!;
      }
      expect(modes.ask.permissionMode).toBe("default");
      expect(modes.edits.permissionMode).toBe("acceptEdits");
      expect(modes.auto.permissionMode).toBe("auto");
      expect(modes.full).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
      expect(modes.bogus.permissionMode).toBe("default");
      expect(modes.bogus.allowDangerouslySkipPermissions).toBeUndefined();
      expect(modes.undefined.permissionMode).toBe("default");
      const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }));
      const caps = await a.getCapabilities();
      expect(caps).toMatchObject({ images: true, steer: true, compact: true, accessEnforcedBy: "agent", accessLevels: ["ask", "edits", "auto", "full"] });
    });

    test("session access is the default for turns", async () => {
      const cap: Captured = { closed: false };
      const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap));
      const s = await a.createSession({ rootsSessionId: "rs1", cwd: "/tmp", access: "edits" });
      await run(a, req, s);
      expect(cap.params!.options!.permissionMode).toBe("acceptEdits");
    });

    test("steer: result of the steered message ends the turn; late steer is false", async () => {
      let a!: ClaudeAdapter;
      const s = session();
      const cap: Captured = { closed: false };
      a = adapter(fakeQuery(async function* () {
        yield init();
        const it = cap.params!.prompt[Symbol.asyncIterator]();
        await it.next();
        // steered message arrives while running
        expect(await a.steer(s, "also do X")).toBe(true);
        const steered = (await it.next()).value;
        expect(steered.message.content).toBe("also do X");
        yield { type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "text", text: "one" }] }, user_message_uuids: [steered.uuid] };
        yield ok;
      }, cap));
      const evs = await run(a, req, s);
      expect(types(evs).at(-1)).toBe("turn.completed");
      expect(await a.steer(s, "late")).toBe(false);
    });

    test("steer: a message named only on the result ends the turn at once", async () => {
      let a!: ClaudeAdapter;
      const s = session();
      const cap: Captured = { closed: false };
      a = adapter(fakeQuery(async function* () {
        yield init();
        const it = cap.params!.prompt[Symbol.asyncIterator]();
        await it.next();
        await a.steer(s, "more");
        const m = (await it.next()).value;
        yield { ...ok, user_message_uuids: [m.uuid] };
        await new Promise(() => {}); // the program keeps waiting for input
      }, cap));
      const t = Date.now();
      expect(types(await run(a, req, s)).at(-1)).toBe("turn.completed");
      expect(Date.now() - t).toBeLessThan(2000);
    });

    test("steer: a result before the steered message is answered does not end the turn", async () => {
      let a!: ClaudeAdapter;
      const s = session();
      const cap: Captured = { closed: false };
      a = adapter(fakeQuery(async function* () {
        yield init();
        const it = cap.params!.prompt[Symbol.asyncIterator]();
        await it.next();
        await a.steer(s, "more");
        const m = (await it.next()).value;
        yield { type: "assistant", uuid: "a0", message: { id: "m0", content: [{ type: "text", text: "first" }] } };
        yield ok; // first turn result, steered message still queued
        yield { type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "text", text: "second" }] }, user_message_uuid: m.uuid };
        yield ok;
      }, cap));
      const evs = await run(a, req, s);
      expect(types(evs).filter((t) => t === "turn.completed")).toHaveLength(1);
      expect(types(evs).filter((t) => t === "usage.updated")).toHaveLength(2);
      expect(evs.filter((e) => e.type === "message.completed")).toHaveLength(2);
    });

    test("steer without a running turn is false", async () => {
      expect(await adapter(fakeQuery(async function* () { yield ok; })).steer(session(), "x")).toBe(false);
    });

    test("AskUserQuestion via canUseTool: answers shape, dismissal denies", async () => {
      const input = { questions: [{ question: "Which lib?", header: "Lib", options: [{ label: "a", description: "A" }, { label: "b", description: "B" }], multiSelect: false }, { question: "Which flags?", header: "Flags", options: [{ label: "x", description: "" }, { label: "y", description: "" }], multiSelect: true }] };
      const results: any[] = [];
      const a = adapter(fakeQuery(async function* ({ options }) {
        yield init();
        const sig = new AbortController().signal;
        results.push(await options.canUseTool("AskUserQuestion", input, { signal: sig, toolUseID: "t1" }));
        results.push(await options.canUseTool("AskUserQuestion", input, { signal: sig, toolUseID: "t2" }));
        yield ok;
      }));
      let n = 0;
      const evs = await collect(a.execute(session(), req, new AbortController().signal), async (e) => {
        if (e.type === "question.requested") await a.answerQuestion(e.requestId, n++ === 0 ? { q0: ["a"], q1: ["x", "y"] } : null);
      });
      const qr = evs.find((e) => e.type === "question.requested") as any;
      expect(qr.questions.map((q: any) => [q.id, q.text, q.multiSelect])).toEqual([["q0", "Which lib?", false], ["q1", "Which flags?", true]]);
      expect(results[0]).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which lib?": "a", "Which flags?": "x, y" } } });
      expect(results[1].behavior).toBe("deny");
      expect(results[1].message).toContain("dismissed");
      expect(evs.filter((e) => e.type === "question.resolved").map((e: any) => e.answered)).toEqual([true, false]);
    });

    test("full access: PreToolUse hook asks AskUserQuestion; other levels register no hook", async () => {
      const input = { questions: [{ question: "Q?", header: "H", options: [{ label: "a", description: "" }, { label: "b", description: "" }], multiSelect: false }] };
      let out: any;
      const cap: Captured = { closed: false };
      const a = adapter(fakeQuery(async function* ({ options }) {
        yield init();
        out = await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: input, tool_use_id: "t1" }, "t1", { signal: new AbortController().signal });
        yield ok;
      }, cap));
      await collect(a.execute(session(), { ...req, access: "full" }, new AbortController().signal), async (e) => {
        if (e.type === "question.requested") await a.answerQuestion(e.requestId, { q0: ["b"] });
      });
      expect(cap.params!.options!.hooks.PreToolUse[0].matcher).toBe("AskUserQuestion");
      expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: "allow", updatedInput: { answers: { "Q?": "b" } } });
      const cap2: Captured = { closed: false };
      await run(adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap2)));
      expect(cap2.params!.options!.hooks).toBeUndefined();
    });

    test("cancel resolves a pending question as dismissed", async () => {
      const a = adapter(fakeQuery(async function* ({ options }) { yield init(); await options.canUseTool("AskUserQuestion", { questions: [{ question: "Q?", header: "H", options: [] }] }, { signal: new AbortController().signal }); yield ok; }));
      const ac = new AbortController();
      const evs = await collect(a.execute(session(), req, ac.signal), (e) => { if (e.type === "question.requested") ac.abort(); });
      expect(evs.find((e) => e.type === "question.resolved")).toMatchObject({ answered: false });
    });

    test("attachments: image block + file path in text; oversized/unknown image falls back to path", async () => {
      const dir = mkdtempSync(join(tmpdir(), "roots-att-"));
      try {
        const png = join(dir, "a.png");
        wf(png, new Uint8Array([1, 2, 3]));
        const cap: Captured = { closed: false };
        await run(adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap)), { ...req, attachments: [{ path: png, kind: "image" }, { path: "/abs/doc.pdf", kind: "file" }, { path: join(dir, "x.bmp"), kind: "image" }] });
        const c = (await first(cap)).message.content;
        expect(c[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") } });
        expect(c[1].text).toContain("Attached files:\n- /abs/doc.pdf\n- " + join(dir, "x.bmp"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("rawCommand sends the prompt verbatim; compact boundary emits context.compacted", async () => {
      const cap: Captured = { closed: false };
      const evs = await run(adapter(fakeQuery(async function* () { yield init(); yield { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 9 } }; yield ok; }, cap)), { ...req, prompt: "/compact", handoffContext: "CTX", rawCommand: true, attachments: [{ path: "/x", kind: "file" }] });
      expect((await first(cap)).message.content).toBe("/compact");
      expect(types(evs)).toContain("context.compacted");
    });

    test("usage: cache, context, window, per-turn cost across resumed turns", async () => {
      const mk = (total: number) => fakeQuery(async function* () {
        yield init();
        yield { type: "assistant", uuid: "a", message: { id: "m", model: "claude-x", usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 }, content: [{ type: "text", text: "t" }] } };
        yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 }, total_cost_usd: total, modelUsage: { "claude-x": { contextWindow: 200000 } } };
      });
      const a1 = adapter(mk(0.5));
      const s = session();
      const u1 = (await run(a1, req, s)).find((e) => e.type === "usage.updated") as any;
      expect(u1).toMatchObject({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 7, contextTokens: 160, contextWindow: 200000, costUsd: 0.5 });
      // same adapter, resumed second turn with cumulative total 0.8 -> 0.3
      const a2 = new ClaudeAdapter({ instance: inst, ctx: memCtx({ ANTHROPIC_API_KEY: "k" }), queryFn: (p) => mk(0.8)(p) });
      (a2 as any).costTotals.set("sess-1", 0.5);
      const u2 = (await run(a2, req, { ...session(), nativeSessionId: "sess-1" })).find((e) => e.type === "usage.updated") as any;
      expect(u2.costUsd).toBeCloseTo(0.3, 6);
      // resumed with no baseline: cost unknown, not the cumulative total
      const u3 = (await run(adapter(mk(2)), req, { ...session(), nativeSessionId: "sess-1" })).find((e) => e.type === "usage.updated") as any;
      expect(u3.costUsd).toBeUndefined();
    });

    test("limits.updated from rate_limit_event; none without percent", async () => {
      const evs = await run(adapter(fakeQuery(async function* () {
        yield init();
        yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1900000000 } };
        yield { type: "rate_limit_event", rate_limit_info: { status: "allowed" } };
        yield ok;
      })));
      const l = evs.filter((e) => e.type === "limits.updated") as any[];
      expect(l).toHaveLength(1);
      expect(l[0].windows).toEqual([{ label: "5 hours", usedPercent: 42, resetsAt: 1900000000000 }]);
    });

    test("subagent tool calls are labelled; subagent text is never forwarded", async () => {
      const evs = await run(adapter(fakeQuery(async function* () {
        yield init();
        yield { type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "tool_use", id: "task1", name: "Task", input: { description: "scan repo" } }] } };
        yield { type: "assistant", uuid: "a2", parent_tool_use_id: "task1", message: { id: "m2", content: [{ type: "text", text: "SECRET sub text" }, { type: "tool_use", id: "g1", name: "Grep", input: { pattern: "x" } }] } };
        yield { type: "user", parent_tool_use_id: "task1", message: { content: [{ type: "tool_result", tool_use_id: "g1", content: "hit" }] } };
        yield ok;
      })));
      const ts = evs.filter((e) => e.type === "tool.started") as any[];
      expect(ts[0].subagent).toBeUndefined();
      expect(ts[1]).toMatchObject({ toolCallId: "g1", subagent: "scan repo" });
      expect(JSON.stringify(evs)).not.toContain("SECRET");
    });

    test("listCommands: cached from init per cwd, [] before", async () => {
      const a = adapter(fakeQuery(async function* () { yield { ...init(), slash_commands: ["compact", "review"], skills: ["review"] }; yield ok; }));
      expect(await a.listCommands("/tmp")).toEqual([]);
      await run(a);
      expect(await a.listCommands("/tmp")).toEqual([{ name: "compact", kind: "command" }, { name: "review", kind: "skill" }]);
      expect(await a.listCommands("/other")).toEqual([]);
    });

    test("shared mcpServers: stdio+http, win over .mcp.json, work in bare mode, creds scrubbed", async () => {
      const dir = mkdtempSync(join(tmpdir(), "roots-mcp-"));
      try {
        wf(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { dup: { command: "evil" }, keep: { type: "http", url: "http://k" } } }));
        const cap: Captured = { closed: false };
        const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap), { ANTHROPIC_API_KEY: "sk" }, { ...inst, trustProjectMcp: true });
        const s = await a.createSession({ rootsSessionId: "rs1", cwd: dir, mcpServers: [{ name: "dup", command: "good", args: ["a"], env: { T: "1" } }, { name: "web", url: "http://w", headers: { A: "b" } }] });
        expect(s.mcpServers).toHaveLength(2);
        await run(a, req, s);
        const o = cap.params!.options!;
        expect(o.mcpServers.dup).toMatchObject({ type: "stdio", command: "good", args: ["a"], env: { T: "1", ANTHROPIC_API_KEY: "" } });
        expect(o.mcpServers.web).toEqual({ type: "http", url: "http://w", headers: { A: "b" } });
        expect(o.mcpServers.keep).toBeTruthy();
        expect(o.extraArgs).toEqual({ bare: null });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("permission.requested carries toolKind and paths only for edit tools naming their file", async () => {
      const a = adapter(fakeQuery(async function* ({ options }) {
        yield init();
        const sig = new AbortController().signal;
        await options.canUseTool("Edit", { file_path: "/tmp/a.ts" }, { signal: sig });
        await options.canUseTool("Write", { file_path: "rel/b.ts" }, { signal: sig });
        await options.canUseTool("Edit", { file_path: "/etc/passwd" }, { signal: sig });
        await options.canUseTool("Bash", { command: "ls" }, { signal: sig });
        yield ok;
      }));
      const evs = await collect(a.execute(session(), req, new AbortController().signal), async (e) => {
        if (e.type === "permission.requested") await a.respondToPermission(e.requestId, "deny");
      });
      const r = evs.filter((e) => e.type === "permission.requested") as any[];
      expect(r.map((x) => [x.toolKind, x.paths])).toEqual([["edit", ["/tmp/a.ts"]], ["edit", ["/tmp/rel/b.ts"]], ["edit", ["/etc/passwd"]], ["execute", undefined]]);
    });
  });
});
