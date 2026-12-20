import { describe, expect, test } from "bun:test";
import { checkAuthAllowed } from "../src/core/compliance.ts";
import { makeApp } from "./helpers.ts";

describe("compliance via ConfigService", () => {
  test("defaults: one instance per builtin driver, all permitted", () => {
    const { config } = makeApp({ instances: [] });
    expect(config.listInstances().map((i) => i.id).sort()).toEqual(["antigravity", "claude", "codex", "cursor", "grok", "opencode"]);
    for (const i of config.listInstances()) expect(checkAuthAllowed(i).allowed).toBe(true);
  });
  test("claude_code_login is unclear: blocked until opt-in, optOut re-blocks", () => {
    const { config } = makeApp({ instances: [] });
    config.setAuthMethod("claude", "claude_code_login", { confirmBillingChange: true });
    const gate = checkAuthAllowed(config.getInstance("claude")!);
    expect(gate.allowed).toBe(false);
    expect(gate.allowed === false && gate.reason).toMatch(/off by default/);
    config.optIn("claude", "claude_code_login");
    expect(checkAuthAllowed(config.getInstance("claude")!).allowed).toBe(true);
    config.optOut("claude", "claude_code_login");
    expect(checkAuthAllowed(config.getInstance("claude")!).allowed).toBe(false);
  });
  test("claude defaults to the API key method", () => {
    const { config } = makeApp({ instances: [] });
    expect(config.getInstance("claude")!.authMethodId).toBe("anthropic_api_key");
  });
  test("migration: legacy claude_subscription maps to claude_code_login without opt-in", () => {
    const { repos, config } = makeApp({ instances: [] });
    repos.instances.upsert({ id: "claude", driverId: "claude", displayName: "Claude Code", authMethodId: "claude_subscription", optedInAuthMethods: ["claude_subscription", "x"], enabled: true });
    config.reload();
    const i = config.getInstance("claude")!;
    expect(i.authMethodId).toBe("claude_code_login");
    expect(i.optedInAuthMethods).toEqual(["x"]);
    expect(checkAuthAllowed(i).allowed).toBe(false);
  });
  test("migration drops a stale legacy opt-in even when the method was already switched", () => {
    const { repos, config } = makeApp({ instances: [] });
    repos.instances.upsert({ id: "claude", driverId: "claude", displayName: "Claude Code", authMethodId: "anthropic_api_key", optedInAuthMethods: ["claude_subscription"], enabled: true });
    config.reload();
    expect(config.getInstance("claude")!.optedInAuthMethods).toEqual([]);
  });
  test("setInstanceOption: codexHome is a Codex setting and needs a folder that exists", () => {
    const { config } = makeApp({ instances: [] });
    config.setInstanceOption("codex", "codexHome", "/tmp");
    expect(config.getInstance("codex")!.codexHome).toBe("/tmp");
    expect(() => config.setInstanceOption("codex", "codexHome", "/no/such/folder")).toThrow("folder that exists");
    expect(() => config.setInstanceOption("claude", "codexHome", "/tmp")).toThrow("Codex-only");
    config.setInstanceOption("codex", "codexHome", "-");
    expect(config.getInstance("codex")!.codexHome).toBeUndefined();
  });
  test("setInstanceOption: claudeConfigDir and trustProjectMcp", () => {
    const { config } = makeApp({ instances: [] });
    config.setInstanceOption("claude", "claudeConfigDir", "/home/u/.claude-personal");
    expect(config.getInstance("claude")!.claudeConfigDir).toBe("/home/u/.claude-personal");
    config.setInstanceOption("claude", "claudeConfigDir", "-");
    expect(config.getInstance("claude")!.claudeConfigDir).toBeUndefined();
    config.setInstanceOption("claude", "trustProjectMcp", "true");
    expect(config.getInstance("claude")!.trustProjectMcp).toBe(true);
    expect(() => config.setInstanceOption("claude", "trustProjectMcp", "yes")).toThrow();
    expect(() => config.setInstanceOption("claude", "bogus", "x")).toThrow(/Unknown setting/);
    expect(() => config.setInstanceOption("codex", "claudeConfigDir", "/x")).toThrow(/Claude-only/);
  });
  test("unclear method blocked until optIn; optOut re-blocks", () => {
    const { config } = makeApp({ instances: [] });
    config.setAuthMethod("codex", "chatgpt_login", { confirmBillingChange: true });
    expect(checkAuthAllowed(config.getInstance("codex")!).allowed).toBe(false);
    config.optIn("codex", "chatgpt_login");
    expect(checkAuthAllowed(config.getInstance("codex")!).allowed).toBe(true);
    config.optOut("codex", "chatgpt_login");
    expect(checkAuthAllowed(config.getInstance("codex")!).allowed).toBe(false);
  });
  test("setAuthMethod across billing modes throws without confirm", () => {
    const { config } = makeApp({ instances: [] });
    expect(() => config.setAuthMethod("codex", "chatgpt_login", { confirmBillingChange: false })).toThrow(/Billing mode/);
    expect(config.getInstance("codex")!.authMethodId).toBe("openai_api_key");
    config.setAuthMethod("codex", "codex_provider_key", { confirmBillingChange: false }); // same mode ok
  });
  test("db overrides persist and addAcpInstance works", () => {
    const { config, repos } = makeApp({ instances: [] });
    config.optIn("grok", "grok_login");
    config.addAcpInstance({ id: "my-acp", displayName: "My ACP", executable: "/bin/agent", args: ["acp"] });
    config.reload();
    expect(config.getInstance("grok")!.optedInAuthMethods).toEqual(["grok_login"]);
    expect(config.getInstance("my-acp")!.driverId).toBe("acp");
    expect(repos.instances.list().length).toBe(2);
  });
});

describe("Grok Build rename and the antigravity driver", () => {
  test("defaults: new display names, cursor defaults to its API key, antigravity to gemini_api_key", () => {
    const { config } = makeApp({ instances: [] });
    expect(config.getInstance("cursor")).toMatchObject({ displayName: "Grok Build (Cursor)", authMethodId: "cursor_api_key" });
    expect(config.getInstance("grok")!.displayName).toBe("Grok Build (xAI CLI)");
    expect(config.getInstance("antigravity")).toMatchObject({ driverId: "antigravity", displayName: "Antigravity", authMethodId: "gemini_api_key" });
  });
  test("a stored database from before still gets the antigravity instance", () => {
    const { repos, config } = makeApp({ instances: [] });
    repos.instances.upsert({ id: "codex", driverId: "codex", displayName: "Codex", authMethodId: "openai_api_key", enabled: true });
    config.reload();
    expect(config.getInstance("antigravity")!.driverId).toBe("antigravity");
  });
  test("stored old default names are updated, custom names are kept", () => {
    const { repos, config } = makeApp({ instances: [] });
    repos.instances.upsert({ id: "cursor", driverId: "cursor", displayName: "Cursor", authMethodId: "cursor_api_key", enabled: true });
    repos.instances.upsert({ id: "grok", driverId: "grok", displayName: "Grok", authMethodId: "xai_api_key", enabled: true });
    repos.instances.upsert({ id: "cursor-work", driverId: "cursor", displayName: "Cursor", authMethodId: "cursor_api_key", enabled: true });
    config.reload();
    expect(config.getInstance("cursor")!.displayName).toBe("Grok Build (Cursor)");
    expect(config.getInstance("grok")!.displayName).toBe("Grok Build (xAI CLI)");
    expect(config.getInstance("cursor-work")!.displayName).toBe("Cursor"); // not a default instance id: left alone
    repos.instances.upsert({ id: "cursor", driverId: "cursor", displayName: "My Cursor", authMethodId: "cursor_api_key", enabled: true });
    config.reload();
    expect(config.getInstance("cursor")!.displayName).toBe("My Cursor");
  });
  test("a stored cursor_login instance is off until opt-in; a stored instance with no method fails closed", () => {
    const { repos, config } = makeApp({ instances: [] });
    repos.instances.upsert({ id: "cursor", driverId: "cursor", displayName: "Cursor", authMethodId: "cursor_login", enabled: true });
    config.reload();
    expect(checkAuthAllowed(config.getInstance("cursor")!).allowed).toBe(false);
    // Old rows could have no stored method, which used to mean cursor_login. Never turn that into the API key silently.
    repos.instances.upsert({ id: "cursor", driverId: "cursor", displayName: "Cursor", enabled: true });
    config.reload();
    const i = config.getInstance("cursor")!;
    expect(i.authMethodId).toBe("cursor_login");
    expect(checkAuthAllowed(i).allowed).toBe(false);
  });
});

describe("ConfigService change events", () => {
  test("setAuthMethod / optIn / addAcpInstance notify listeners with prev and next", () => {
    const { config } = makeApp({ instances: [] });
    const seen: string[] = [];
    const off = config.onChange((id, prev, next) => seen.push(`${id}:${prev?.authMethodId ?? "-"}>${next.authMethodId}`));
    config.setAuthMethod("codex", "codex_provider_key", { confirmBillingChange: false });
    config.optIn("codex", "chatgpt_login");
    config.addAcpInstance({ id: "x", displayName: "X", executable: "x" });
    expect(seen.length).toBe(3);
    expect(seen[0]).toBe("codex:openai_api_key>codex_provider_key");
    off();
    config.optOut("codex", "chatgpt_login");
    expect(seen.length).toBe(3);
  });
  test("a throwing listener cannot break config writes", () => {
    const { config } = makeApp({ instances: [] });
    config.onChange(() => { throw new Error("boom"); });
    config.setAuthMethod("codex", "codex_provider_key", { confirmBillingChange: false });
    expect(config.getInstance("codex")!.authMethodId).toBe("codex_provider_key");
  });
  test("clearLastModel and native auth bookkeeping", () => {
    const { config } = makeApp({ instances: [] });
    config.setLastModel("codex", "m"); config.clearLastModel("codex");
    expect(config.lastModelByInstance.codex).toBeUndefined();
    config.setNativeAuthMethod("s:codex", "a");
    expect(config.getNativeAuthMethod("s:codex")).toBe("a");
    config.setNativeAuthMethod("s:codex", undefined);
    expect(config.getNativeAuthMethod("s:codex")).toBeUndefined();
  });
});
