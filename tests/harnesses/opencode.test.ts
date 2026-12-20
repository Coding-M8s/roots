import { describe, expect, test } from "bun:test";
import { evaluateOpencodeModel, parseOpencodeAuthList, checkAuthAllowed, AUTH_METHODS } from "../../src/core/compliance.ts";
import { BLOCKED_MODEL_NOTE, createOpencodeAdapter, parseOpencodeModels } from "../../src/harnesses/opencode/index.ts";
import { askEnv, askRules, stillAllowed, type OpencodeRule } from "../../src/harnesses/opencode/permissions.ts";
import type { AgentInstanceConfig } from "../../src/core/types.ts";
import { collect, fakeAcpAgent, memCtx } from "./helpers.ts";

const REAL = "\x1b[90m┌\x1b[39m  Credentials \x1b[90m~/.local/share/opencode/auth.json\x1b[39m\n│\n\x1b[32m●\x1b[39m  OpenAI \x1b[90moauth\x1b[39m\n│\n└  1 credentials\n";
const MIXED = `┌  Credentials ~/.local/share/opencode/auth.json
│
●  Anthropic oauth
│
●  GitHub Copilot oauth
│
●  OpenRouter api
│
●  OpenAI api
│
└  4 credentials

┌  Environment
│
●  Google GOOGLE_GENERATIVE_AI_API_KEY
│
└  1 environment variable
`;

const allowAll: OpencodeRule = { action: "*", resource: "*", effect: "allow" };
/** Like OpenCode: rules from OPENCODE_CONFIG_CONTENT are appended to the agent's own. */
const agentList = (own: OpencodeRule[]) => async (_exe: string, env: Record<string, string | undefined>) => {
  const extra = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT).agents.build.permissions : [];
  return JSON.stringify([{ id: "build", permissions: [...own, ...extra] }]);
};
const fakeAgentList = agentList([allowAll]);

const inst: AgentInstanceConfig = { id: "oc", driverId: "opencode", displayName: "OpenCode", authMethodId: "opencode_providers", executable: "/bin/sh" };
const session = { rootsSessionId: "rs", instanceId: "oc", nativeSessionId: "sess-1", cwd: "/tmp" };

function adapter(authList: string | (() => string), fake = fakeAcpAgent(() => {}, { models: true }), instance = inst) {
  let calls = 0;
  const ad = createOpencodeAdapter(
    instance,
    memCtx(),
    { transportFactory: () => fake.transport, cliModels: async () => parseOpencodeModels("anthropic/claude-x\nopenai/gpt-5\nopencode/big-pickle\nollama/qwen\nm1\n") },
    { runAuthList: async () => (calls++, typeof authList === "string" ? authList : authList()), runAgentList: fakeAgentList },
  );
  return { ad, fake, calls: () => calls };
}

describe("opencode auth list parsing", () => {
  test("real output (ANSI, display names)", () => {
    expect(parseOpencodeAuthList(REAL)).toEqual([{ provider: "openai", type: "oauth" }]);
  });
  test("mixed credentials + environment section", () => {
    expect(parseOpencodeAuthList(MIXED)).toEqual([
      { provider: "anthropic", type: "oauth" },
      { provider: "github-copilot", type: "oauth" },
      { provider: "openrouter", type: "api" },
      { provider: "openai", type: "api" },
      { provider: "google", type: "env" },
    ]);
    expect(parseOpencodeAuthList("┌  Credentials\n│\n└  0 credentials\n")).toEqual([]);
  });
});

describe("opencode auth list, OpenCode 2.6", () => {
  // Shape recorded from OpenCode 2.6.4 (ids removed).
  const JSON_LIST = JSON.stringify([
    { id: "openai", name: "OpenAI", connections: [{ type: "credential", id: "c1", label: "OpenAI", method: "oauth" }] },
    { id: "openrouter", name: "OpenRouter", connections: [{ type: "credential", id: "c2", label: "OpenRouter", method: "key" }] },
    { id: "anthropic", name: "Anthropic", connections: [{ type: "credential", id: "c3", label: "Anthropic", method: "oauth" }] },
  ]);
  test("JSON: a plan login stays blocked, an API key is allowed", () => {
    const c = parseOpencodeAuthList(JSON_LIST);
    expect(c).toEqual([{ provider: "openai", type: "oauth" }, { provider: "openrouter", type: "api" }, { provider: "anthropic", type: "oauth" }]);
    const gate = (m: string) => evaluateOpencodeModel({ optedInAuthMethods: [] }, m, c).allowed;
    expect([gate("openai/gpt-6"), gate("anthropic/claude-x"), gate("openrouter/x/y")]).toEqual([false, false, true]);
  });
  test("the account line names each login and marks plan logins that Roots does not use", async () => {
    const a = createOpencodeAdapter({ id: "opencode", driverId: "opencode", displayName: "OpenCode" } as any, {} as any, {}, { runAuthList: async () => JSON_LIST });
    expect(await (a as any).cfg.account()).toEqual({ label: "Logins: openai plan login (not used) · openrouter key · anthropic plan login (not used)" });
  });
  test("text that Roots cannot read refuses, it never means no logins", () => {
    expect(() => parseOpencodeAuthList("OpenAI      OAuth                       stored\nOpenRouter  OpenRouter  stored\n")).toThrow("cannot read");
    expect(parseOpencodeAuthList("┌  Credentials ~/.local/share/opencode/auth.json\n│\n└  0 credentials\n")).toEqual([]);
    expect(parseOpencodeAuthList("")).toEqual([]);
  });
});

describe("opencode provider gate (pure)", () => {
  const creds = parseOpencodeAuthList(MIXED);
  const gate = (m: string | undefined, opted = false, c = creds) => evaluateOpencodeModel({ optedInAuthMethods: opted ? ["opencode_oauth_providers"] : [] }, m, c);
  test("anthropic oauth always refused, even opted in", () => {
    expect(gate("anthropic/claude-sonnet")).toMatchObject({ allowed: false, restricted: true });
    expect(gate("anthropic/claude-sonnet", true)).toMatchObject({ allowed: false, restricted: true });
  });
  test("other oauth refused unless opted in; api/env/local/zen allowed", () => {
    expect(gate("github-copilot/gpt-5")).toMatchObject({ allowed: false, restricted: false });
    expect(gate("github-copilot/gpt-5", true).allowed).toBe(true);
    expect(gate("openrouter/x").allowed).toBe(true);
    expect(gate("google/gemini").allowed).toBe(true);
    expect(gate("ollama/qwen").allowed).toBe(true);
    expect(gate("opencode/big-pickle").allowed).toBe(true);
  });
  test("oauth wins when a provider has both oauth and api credentials", () => {
    const both = parseOpencodeAuthList("●  OpenAI api\n●  OpenAI oauth\n");
    expect(gate("openai/gpt-5", false, both).allowed).toBe(false);
  });
  test("unknown model: refused only when an oauth credential exists", () => {
    expect(gate(undefined).allowed).toBe(false);
    expect(gate(undefined, false, parseOpencodeAuthList("●  OpenRouter api\n")).allowed).toBe(true);
    expect(gate(undefined, false, []).allowed).toBe(true);
  });
  test("opencode_oauth_providers is an unclear method with evidence", () => {
    const m = AUTH_METHODS.opencode.find((x) => x.id === "opencode_oauth_providers")!;
    expect(m).toMatchObject({ compliance: "unclear", mode: "subscription" });
    expect(m.evidence.length).toBeGreaterThan(20);
    expect(checkAuthAllowed(inst).allowed).toBe(true);
  });
});

describe("opencode adapter gate", () => {
  test("session creation with a blocked model is refused (no session/new)", async () => {
    const { ad, fake } = adapter(MIXED);
    await expect(ad.createSession({ rootsSessionId: "rs", cwd: "/tmp", modelId: "anthropic/claude-sonnet" })).rejects.toThrow(/Claude Pro\/Max/);
    expect(fake.received.some((r) => r.method === "session/new")).toBe(false);
  });

  test("no model selected: agent default is gated after creation (session currentModelId)", async () => {
    // fake agent reports currentModelId "m1" (no provider prefix) -> unknown provider + oauth cred present -> refused
    const { ad } = adapter("●  GitHub Copilot oauth\n");
    await expect(ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" })).rejects.toThrow(/Select an explicit model/);
    // anthropic oauth present + unknown default -> anthropic refusal
    await expect(adapter(MIXED).ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" })).rejects.toThrow(/Claude Pro\/Max/);
    const ok = adapter("┌  Credentials\n└  0 credentials\n");
    expect((await ok.ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" })).nativeSessionId).toBe("sess-1");
  });

  test("every turn is gated on fresh credentials and emits execution.error", async () => {
    let list = "●  OpenRouter api\n";
    const { ad, fake } = adapter(() => list);
    const s = { ...session, modelId: "openrouter/x" };
    const refused = { ...session, modelId: "github-copilot/gpt-5" };
    list = MIXED;
    const ev = await collect(ad.execute({ ...refused }, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(ev.map((e) => e.type)).toEqual(["turn.started", "execution.error"]);
    expect((ev[1] as any).message).toContain("github-copilot");
    expect(fake.received.some((r) => r.method === "session/prompt")).toBe(false);
    // login status changes between turns are picked up (auth list re-read each turn)
    list = "●  OpenAI oauth\n";
    const ev2 = await collect(ad.execute({ ...s, modelId: "openai/gpt-5" }, { turnId: "t2", prompt: "x" }, new AbortController().signal));
    expect(ev2.at(-1)!.type).toBe("execution.error");
  });

  test("auth list failure fails closed", async () => {
    const { ad } = adapter(() => {
      throw new Error("boom");
    });
    const ev = await collect(ad.execute({ ...session, modelId: "opencode/big-pickle" }, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(ev.at(-1)).toMatchObject({ type: "execution.error" });
    expect((ev.at(-1) as any).message).toContain("Cannot verify");
  });

  test("allowed model runs; setModel to blocked model is refused", async () => {
    const fake = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async () => ({ stopReason: "end_turn" }));
    }, { models: true });
    const { ad } = adapter("●  OpenRouter api\n●  Anthropic oauth\n", fake);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp", modelId: "openrouter/x" }).catch((e) => e);
    // fake agent has no set_model handler for the unknown id; the gate itself passed
    expect(String(s)).not.toContain("Claude Pro/Max");
    await expect(ad.setModel({ ...session }, "anthropic/claude-x")).rejects.toThrow(/Claude Pro\/Max/);
  });

  test("listModels marks blocked models", async () => {
    const { ad } = adapter(MIXED);
    const models = await ad.listModels();
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    expect(byId["anthropic/claude-x"]!.description).toContain(BLOCKED_MODEL_NOTE);
    expect(byId["openai/gpt-5"]!.description ?? "").not.toContain(BLOCKED_MODEL_NOTE); // openai is api-key in MIXED
    expect(byId["opencode/big-pickle"]!.description ?? "").not.toContain(BLOCKED_MODEL_NOTE);
    expect(byId["ollama/qwen"]!.description ?? "").not.toContain(BLOCKED_MODEL_NOTE);
  });
});

describe("opencode asks before it acts", () => {
  const list = (own: OpencodeRule[]) => (env: Record<string, string>) => agentList(own)("", env);
  const last = (rules: OpencodeRule[], action: string) => rules.findLast((r) => r.action === action || r.action === "*")?.effect;

  test("allow becomes ask, reading stays free, .env files ask", () => {
    const r = askRules([allowAll]);
    for (const t of ["edit", "shell", "external_directory", "webfetch", "github_create_issue"]) expect(last(r, t)).toBe("ask");
    for (const t of ["glob", "grep", "subagent"]) expect(last(r, t)).toBe("allow");
    expect(r.findLast((x) => x.resource === "*.env")).toEqual({ action: "read", resource: "*.env", effect: "ask" });
  });
  test("the user's deny rules and their order are kept", () => {
    const deny: OpencodeRule = { action: "shell", resource: "rm *", effect: "deny" };
    const r = askRules([allowAll, deny, { action: "edit", resource: "docs/**", effect: "allow" }]);
    expect(r.at(-2)).toEqual(deny);
    expect(r.at(-1)).toEqual({ action: "edit", resource: "docs/**", effect: "ask" });
  });
  test("rules go on the agent, project settings are off, other user settings stay", async () => {
    const env = await askEnv(list([allowAll, { action: "shell", resource: "git *", effect: "allow" }]), '{"model":"x/y","agents":{"build":{"color":"red"}}}');
    const c = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
    expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
    expect(c.model).toBe("x/y");
    expect(c.agents.build.color).toBe("red");
    expect(last(c.agents.build.permissions, "shell")).toBe("ask");
  });
  test("refuses when the rules do not take effect or cannot be read", async () => {
    await expect(askEnv(async () => JSON.stringify([{ id: "build", permissions: [allowAll] }]))).rejects.toThrow("still allowed for build: *");
    await expect(askEnv(async () => "unknown command")).rejects.toThrow("Update OpenCode");
    await expect(askEnv(list([allowAll]), "{ // comment\n}")).rejects.toThrow("not plain JSON");
    expect(stillAllowed([{ id: "b", permissions: [{ action: "*", resource: "*", effect: "ask" }, { action: "shell", resource: "git *", effect: "allow" }] }])).toBe("b: shell");
  });
});

describe("opencode warm-up", () => {
  const build = (runAgentList: typeof fakeAgentList) => {
    const fake = fakeAcpAgent(() => {}, { models: true });
    let spawns = 0;
    const ad = createOpencodeAdapter(inst, memCtx(), { transportFactory: () => (spawns++, fake.transport) }, { runAuthList: async () => "┌  Credentials\n└  0 credentials\n", runAgentList });
    return { ad, fake, spawns: () => spawns };
  };
  test("a turn after warm-up reuses the connection, and the ask check came before session/new", async () => {
    let checks = 0;
    const { ad, fake, spawns } = build(async (exe, env) => (checks++, fakeAgentList(exe, env)));
    await ad.warmUp!();
    expect([spawns(), checks]).toEqual([1, 2]);
    expect(fake.received.some((r) => r.method === "session/new")).toBe(false);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" });
    await collect(ad.execute(s, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect([spawns(), checks]).toEqual([1, 2]);
    expect(fake.received.some((r) => r.method === "session/new")).toBe(true);
  });
  test("a failed warm-up does not break the turn, which reports the error itself", async () => {
    const { ad, spawns } = build(async () => JSON.stringify([{ id: "build", permissions: [allowAll] }]));
    await expect(ad.warmUp!()).rejects.toThrow("still allowed");
    await expect(ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" })).rejects.toThrow("still allowed");
    expect(spawns()).toBe(0);
  });
});
