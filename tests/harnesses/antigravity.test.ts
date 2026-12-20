import { describe, expect, test } from "bun:test";
import { AUTH_METHODS, checkAuthAllowed, defaultAuthMethodId } from "../../src/core/compliance.ts";
import { agyVersionProblem, antigravityDriver, createAntigravityAdapter, parseAgyVersion, STRIPPED_ENV } from "../../src/harnesses/antigravity/index.ts";
import { allDrivers } from "../../src/harnesses/index.ts";
import type { AgentInstanceConfig } from "../../src/core/types.ts";
import { collect, memCtx } from "./helpers.ts";
import { fakeAuthAgent } from "./authFake.ts";

// agy is not installed here: everything below runs against fakes (live-unverified).
const keyInst: AgentInstanceConfig = { id: "antigravity", driverId: "antigravity", displayName: "Antigravity", authMethodId: "gemini_api_key", executable: "/bin/sh" };
const loginInst: AgentInstanceConfig = { ...keyInst, authMethodId: "antigravity_login", optedInAuthMethods: ["antigravity_login"] };
const opts = { rootsSessionId: "rs", cwd: "/tmp" };
const OK = { runVersion: async () => "agy 1.5.22\n" };

function mk(
  instance: AgentInstanceConfig,
  advertised: string[] = [],
  deps: Parameters<typeof createAntigravityAdapter>[3] = OK,
  fakeOpts: Parameters<typeof fakeAuthAgent>[2] = {},
  secrets: Record<string, string> = { GEMINI_API_KEY: "gem-test-key" },
  setup?: Parameters<typeof fakeAuthAgent>[1],
) {
  const fake = fakeAuthAgent(advertised, setup, fakeOpts);
  let spec: { command: string; args: string[]; env: Record<string, string | undefined> } | undefined;
  const ad = createAntigravityAdapter(instance, memCtx(secrets), { transportFactory: (s) => ((spec = s), fake.transport) }, deps);
  return { fake, ad, spec: () => spec! };
}

describe("agy version gate", () => {
  test("parses plain and agy_acp_server_ versions; unparseable is undefined", () => {
    expect(parseAgyVersion("1.5.22")).toEqual([1, 5, 22]);
    expect(parseAgyVersion("agy_acp_server_1.5.22")).toEqual([1, 5, 22]);
    expect(parseAgyVersion("agy version 1.5.1\n")).toEqual([1, 5, 1]);
    expect(parseAgyVersion("dev-build")).toBeUndefined();
    expect(parseAgyVersion(undefined)).toBeUndefined();
  });
  test("refuses below 1.5.1, accepts 1.5.1 and newer, never blocks on unparseable", () => {
    const msg = "Roots needs Antigravity CLI 1.5.1 or later. Run the install command again: curl -fsSL https://antigravity.google/cli/install.sh | bash";
    expect(agyVersionProblem("1.5.0")).toBe(msg);
    expect(agyVersionProblem("agy_acp_server_1.4.99")).toBe(msg);
    expect(agyVersionProblem("0.9.0")).toBe(msg);
    expect(agyVersionProblem("1.5.1")).toBeNull();
    expect(agyVersionProblem("1.5.22")).toBeNull();
    expect(agyVersionProblem("1.10.0")).toBeNull();
    expect(agyVersionProblem("2.0.0")).toBeNull();
    expect(agyVersionProblem("???")).toBeNull();
  });
});

describe("antigravity driver registration", () => {
  test("definition", () => {
    expect(antigravityDriver).toMatchObject({ id: "antigravity", displayName: "Antigravity", executables: ["agy"], defaultAuthMethodId: "gemini_api_key" });
    expect(allDrivers.map((d) => d.id)).toContain("antigravity");
  });
  test("compliance: key permitted (default), login unclear and opt-in", () => {
    expect(AUTH_METHODS.antigravity.map((m) => [m.id, m.compliance, m.mode, m.secretName])).toEqual([
      ["gemini_api_key", "permitted", "api_key", "GEMINI_API_KEY"],
      ["antigravity_login", "unclear", "subscription", undefined],
    ]);
    expect(defaultAuthMethodId("antigravity")).toBe("gemini_api_key");
    expect(checkAuthAllowed({ ...keyInst, authMethodId: "antigravity_login" }).allowed).toBe(false);
    expect(checkAuthAllowed(loginInst).allowed).toBe(true);
  });
});

describe("antigravity adapter over fakes", () => {
  test("command is `agy acp` plus instance args, with no storage flags", async () => {
    const t = mk({ ...keyInst, args: ["--foo"] });
    await t.ad.createSession(opts);
    expect(t.spec().args).toEqual(["acp", "--foo"]);
    expect(t.spec().args.join(" ")).not.toMatch(/gemini-dir|app-data-dir/);
    expect(Object.keys(t.spec().env).some((k) => k.startsWith("AGY_") && k !== "AGY_ACP_CCPA_PROJECT" && k !== "AGY_ACP_ENABLE_OAUTH")).toBe(false);
  });

  test("gemini_api_key: key only in child env; authenticate(gemini-api-key) forced even if not advertised", async () => {
    const t = mk(keyInst, ["something-else"]);
    await t.ad.createSession(opts);
    expect(t.spec().env.GEMINI_API_KEY).toBe("gem-test-key");
    expect(t.spec().args.join(" ")).not.toContain("gem-test-key");
    expect(t.fake.auth).toEqual([{ methodId: "gemini-api-key" }]);
  });

  test("both modes strip inherited credential and project variables; login mode also strips the Gemini key", async () => {
    expect(STRIPPED_ENV).toEqual([
      "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT",
      "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GEMINI_HOME", "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH",
    ]);
    for (const instance of [keyInst, loginInst]) {
      const t = mk(instance);
      await t.ad.createSession(opts);
      for (const name of STRIPPED_ENV) expect(name in t.spec().env && t.spec().env[name] === undefined).toBe(true);
    }
    const l = mk(loginInst);
    await l.ad.createSession(opts);
    expect("GEMINI_API_KEY" in l.spec().env && l.spec().env.GEMINI_API_KEY === undefined).toBe(true);
  });

  test("antigravity_login: never authenticates, even when a method is advertised", async () => {
    const t = mk(loginInst, ["gemini-api-key", "oauth"]);
    await t.ad.createSession(opts);
    expect(t.fake.auth).toEqual([]);
  });

  test("antigravity_login: auth-required error (-32000) becomes the sign-in message", async () => {
    const t = mk(loginInst, [], OK, { sessionError: { code: -32000, message: "Authentication required" } });
    await expect(t.ad.createSession(opts)).rejects.toThrow("Antigravity is not signed in. Run `agy login` in your terminal.");
    // another error code is shown as it is
    const o = mk(loginInst, [], OK, { sessionError: { code: -32603, message: "boom" } });
    await expect(o.ad.createSession(opts)).rejects.toThrow("boom");
  });

  test("antigravity_login not opted in: no process starts", async () => {
    const t = mk({ ...loginInst, optedInAuthMethods: [] });
    const events = await collect(t.ad.execute({ rootsSessionId: "rs", instanceId: "antigravity", nativeSessionId: "s", cwd: "/tmp" }, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "execution.error"]);
    expect(t.fake.received).toEqual([]);
  });

  test("missing GEMINI_API_KEY is not ready", async () => {
    const t = mk(keyInst, [], OK, {}, {});
    const st = await t.ad.getAuthStatus();
    expect(st).toMatchObject({ ready: false, methodId: "gemini_api_key" });
    expect(st.detail).toContain("GEMINI_API_KEY");
  });

  test("version gate: old CLI is refused before spawn and in status; unparseable passes", async () => {
    const old = mk(keyInst, [], { runVersion: async () => "1.5.0" });
    expect(await old.ad.getAuthStatus()).toMatchObject({ ready: false, detail: "Roots needs Antigravity CLI 1.5.1 or later. Run the install command again: curl -fsSL https://antigravity.google/cli/install.sh | bash" });
    await expect(old.ad.createSession(opts)).rejects.toThrow("Roots needs Antigravity CLI 1.5.1 or later. Run the install command again: curl -fsSL https://antigravity.google/cli/install.sh | bash");
    expect(old.fake.received).toEqual([]);
    const odd = mk(keyInst, [], { runVersion: async () => "weird build" });
    expect((await odd.ad.getAuthStatus()).ready).toBe(true);
    await odd.ad.createSession(opts);
  });

  test("version gate also checks the version agy reports in initialize", async () => {
    const t = mk(keyInst, [], OK, { agentInfo: { name: "agy", version: "agy_acp_server_1.4.0" } });
    await expect(t.ad.createSession(opts)).rejects.toThrow("Roots needs Antigravity CLI 1.5.1 or later");
    expect(t.fake.killed()).toBe(true);
    const ok = mk(keyInst, [], OK, { agentInfo: { name: "agy", version: "agy_acp_server_1.5.22" } });
    await ok.ad.createSession(opts);
  });

  test("interaction_ permission requests reach the user with option names unchanged", async () => {
    const names = ["Yes, allow", "No, tell Antigravity what to do instead", "Always (this workspace)"];
    const t = mk(keyInst, [], OK, {}, undefined, (a) => {
      a.onRequest("session/prompt", async (c: any) => {
        await c.client.request("session/request_permission", {
          sessionId: "sess-1",
          toolCall: { toolCallId: "interaction_42", title: "Question from agent" },
          options: [
            { optionId: "o1", name: names[0], kind: "allow_once" },
            { optionId: "o2", name: names[1], kind: "reject_once" },
            { optionId: "o3", name: names[2], kind: "allow_always" },
          ],
        });
        return { stopReason: "end_turn" };
      });
    });
    const s = await t.ad.createSession(opts);
    let seen: any;
    const events = await collect(t.ad.execute(s, { turnId: "t", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") {
        seen = e;
        await t.ad.respondToPermission!(e.requestId, "o1");
      }
    });
    expect(seen.toolCallId).toBe("interaction_42");
    expect(seen.options.map((o: any) => o.label)).toEqual(names);
    expect(events.at(-1)!.type).toBe("turn.completed");
  });
});
