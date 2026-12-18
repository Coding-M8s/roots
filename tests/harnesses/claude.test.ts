import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter, NO_KEY_DETAIL, buildChildEnv, buildLoginEnv, parseAuthStatus, loadTrustedMcpServers, toolKind, type ClaudeQueryFn } from "../../src/harnesses/claude/adapter.ts";
import { allDrivers } from "../../src/harnesses/index.ts";
import type { AgentEvent, AgentInstanceConfig } from "../../src/core/types.ts";
import { collect, memCtx } from "./helpers.ts";

const inst: AgentInstanceConfig = { id: "claude", driverId: "claude", displayName: "Claude", authMethodId: "anthropic_api_key", executable: "claude" };
const session = () => ({ rootsSessionId: "rs1", instanceId: "claude", nativeSessionId: "", cwd: "/tmp" });
const req = { turnId: "t1", prompt: "hi" };

const init = (src = "ANTHROPIC_API_KEY") => ({ type: "system", subtype: "init", apiKeySource: src, session_id: "sess-1", model: "claude-x" });
const ok = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.01 };

interface Captured { params?: { prompt: string; options?: Record<string, any> }; closed: boolean }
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
    expect(cap.params!.prompt).toBe("CTX\n\n---\n\nhi");
  });

  test("second turn resumes native session", async () => {
    const cap: Captured = { closed: false };
    const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap));
    const s = { ...session(), nativeSessionId: "sess-1" };
    const evs = await collect(a.execute(s, req, new AbortController().signal));
    expect(cap.params!.options!.resume).toBe("sess-1");
    expect((evs.find((e) => e.type === "session.started") as any).resumed).toBe(true);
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

  test("setModel stored for next turn; listModels aliases", async () => {
    const cap: Captured = { closed: false };
    const a = adapter(fakeQuery(async function* () { yield init(); yield ok; }, cap));
    const s = session();
    await a.setModel(s, "opus");
    await collect(a.execute(s, req, new AbortController().signal));
    expect(cap.params!.options!.model).toBe("opus");
    expect((await a.listModels()).map((m) => m.id)).toEqual(["default", "sonnet", "opus", "haiku"]);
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
});
