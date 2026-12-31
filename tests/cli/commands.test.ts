import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/storage/db.ts";
import { makeRepos } from "../../src/storage/repositories.ts";
import { parseArgs } from "../../src/cli/args.ts";
import { pickOption } from "../../src/cli/commands.ts";
import { createRuntime } from "../../src/cli/runtime.ts";
import { selectPlanLogin } from "../../src/cli/setup.ts";
import { ConfigService } from "../../src/config/config.ts";
import { findAuthMethod } from "../../src/core/compliance.ts";

const MAIN = join(import.meta.dir, "..", "..", "src", "cli", "main.tsx");
let dataDir = "";
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "roots-cli-")); });

function spawn(args: string[], env: Record<string, string> = {}, stdin: "ignore" | "pipe" = "ignore") {
  return Bun.spawn(["bun", MAIN, ...args], {
    cwd: dataDir,
    env: { ...process.env, ROOTS_DATA_DIR: dataDir, ROOTS_TEST_MOCK: "1", NODE_ENV: "test", ...env },
    stdin, stdout: "pipe", stderr: "pipe",
  });
}
async function roots(args: string[], env: Record<string, string> = {}) {
  const p = spawn(args, env);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code };
}

describe("arg parsing", () => {
  test("flags, values, --args list and --", () => {
    const a = parseArgs(["agents", "add", "x", "--command", "foo", "--args", "a", "b", "--", "--acp"]);
    expect(a.positionals).toEqual(["agents", "add", "x"]);
    expect(a.flags.command).toBe("foo");
    expect(a.flags.args).toEqual(["a", "b"]);
    expect(a.rest).toEqual(["--acp"]);
    expect(parseArgs(["-c"]).flags.continue).toBe(true);
    expect(parseArgs(["--agent=codex"]).flags.agent).toBe("codex");
    expect(() => parseArgs(["--agent"])).toThrow();
  });
});

describe("non-interactive CLI", () => {
  test("--help and --version", async () => {
    const h = await roots(["--help"]);
    expect(h.code).toBe(0);
    expect(h.stdout).toContain("Usage");
    expect(h.stdout).toContain("roots run");
    const v = await roots(["--version"]);
    expect(v.code).toBe(0);
    expect(v.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("agents table", async () => {
    const r = await roots(["agents"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("ID");
    expect(r.stdout).toContain("BILLING");
    expect(r.stdout).toContain("mock-a");
  });

  test("agents add registers a generic ACP agent", async () => {
    const r = await roots(["agents", "add", "myacp", "--command", "my-agent", "--args", "--stdio"]);
    expect(r.code).toBe(0);
    const list = await roots(["agents"]);
    expect(list.stdout).toContain("myacp");
  });

  test("models", async () => {
    const r = await roots(["models", "mock-a"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("mock-1");
    expect((await roots(["models", "nope"])).code).toBe(1);
  });

  test("run streams text to stdout and sessions lists it", async () => {
    const r = await roots(["run", "say hello", "--agent", "mock-a"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("Hello world\n");
    const s = await roots(["sessions"]);
    expect(s.code).toBe(0);
    expect(s.stdout).toContain("say hello");
    const found = await roots(["sessions", "--search", "say hello"]);
    expect(found.stdout).toContain("say hello");
    const none = await roots(["sessions", "--search", "zzz-nothing"]);
    expect(none.stdout).toContain("No sessions match");
  });

  test("tool lines go to stderr", async () => {
    const r = await roots(["run", "edit", "--agent", "mock-a"], { ROOTS_TEST_MOCK_SCRIPT: JSON.stringify({ deltas: ["done"], tool: { title: "edit a.ts", files: ["a.ts"] } }) });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("done\n");
    expect(r.stderr).toContain("edit a.ts");
  });

  test("unattended permission requests are cancelled, never answered with an option", async () => {
    const r = await roots(["run", "x", "--agent", "mock-a"], { ROOTS_TEST_MOCK_SCRIPT: JSON.stringify({ deltas: ["ok"], permission: { title: "Write" } }) });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('permission "Write": cancelled');
  });

  test("auth not ready exits 2 (blocked), prompt gets recorded", async () => {
    const r = await roots(["run", "x", "--agent", "mock-a"], { ROOTS_TEST_MOCK_AUTH_READY: "0" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("not ready");
  });

  test("sessions and auth status spawn/probe no agents", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { ROOTS_DATA_DIR: dataDir, ROOTS_TEST_MOCK: "1", NODE_ENV: "test" });
    try {
      const lazy = await createRuntime();
      expect(lazy.controller.getState().agents).toEqual([]); // not even detect
      await lazy.controller.dispose();
      const eager = await createRuntime({ agents: true });
      const v = eager.controller.getState().agents.find((x) => x.instanceId === "mock-a")!;
      expect(v.availability?.installed).toBe(true);
      expect(v.auth).toBeUndefined(); // detect only
      await eager.controller.dispose();
    } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
    const st = await roots(["auth", "status"]);
    expect(st.code).toBe(0);
    expect(st.stdout).not.toMatch(/not ready|\bready\b/);
  });

  test("agent error exits 1", async () => {
    const r = await roots(["run", "x", "--agent", "mock-a"], { ROOTS_TEST_MOCK_SCRIPT: JSON.stringify({ failWith: "boom" }) });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("boom");
  });

  test("compliance-blocked agent exits 2", async () => {
    // Seed a Claude instance on the opt-in login method that has NOT been opted into.
    const db = openDb(join(dataDir, "roots.db"));
    makeRepos(db).instances.upsert({ id: "claude", driverId: "claude", displayName: "Claude Code", authMethodId: "claude_code_login", enabled: true });
    db.sqlite.close();
    const r = await roots(["run", "hi", "--agent", "claude"]);
    expect(r.code).toBe(2);
    expect(r.stderr.toLowerCase()).toContain("off by default");
    const a = await roots(["agents"]);
    expect(a.stdout).toContain("claude");
    expect(a.stdout.toLowerCase()).toContain("off by default");
  });

  test("SIGINT during run exits 130", async () => {
    const p = spawn(["run", "x", "--agent", "mock-a"], { ROOTS_TEST_MOCK_SCRIPT: JSON.stringify({ deltas: ["part"], holdUntilAbort: true }) });
    const reader = p.stdout.getReader();
    let seen = "";
    while (!seen.includes("part")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    p.kill("SIGINT");
    expect(await p.exited).toBe(130);
  });

  test("second SIGINT forces exit even if the agent ignores cancel", async () => {
    const p = spawn(["run", "x", "--agent", "mock-a"], { ROOTS_TEST_MOCK_SCRIPT: JSON.stringify({ deltas: ["part"], ignoreAbort: true }) });
    const reader = p.stdout.getReader();
    let seen = "";
    while (!seen.includes("part")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    const t = Date.now();
    p.kill("SIGINT");
    await Bun.sleep(300);
    p.kill("SIGINT");
    expect(await p.exited).toBe(130);
    expect(Date.now() - t).toBeLessThan(8000);
  }, 20000);

  test("mock hook requires NODE_ENV=test", async () => {
    const r = await roots(["agents"], { NODE_ENV: "production" });
    expect(r.stdout).not.toContain("mock-a");
  }, 30000);

  test("auth use: claude_code_login needs billing confirmation, is off until opt-in; legacy id unknown", async () => {
    expect((await roots(["auth", "use", "claude", "claude_code_login"])).code).toBe(1);
    const ok0 = await roots(["auth", "use", "claude", "claude_code_login", "--confirm-billing-change"]);
    expect(ok0.code).toBe(0);
    expect(ok0.stdout).toContain("off until you opt in");
    expect((await roots(["auth", "use", "claude", "claude_subscription"])).code).toBe(1);
    const billing = await roots(["auth", "use", "codex", "chatgpt_login"]);
    expect(billing.code).toBe(1);
    expect(billing.stderr).toContain("--confirm-billing-change");
    const ok = await roots(["auth", "use", "codex", "chatgpt_login", "--confirm-billing-change"]);
    expect(ok.code).toBe(0);
  });

  test("auth optin shows evidence + risk notice and needs consent", async () => {
    const noConsent = await roots(["auth", "optin", "codex", "chatgpt_login"]);
    expect(noConsent.code).toBe(1);
    expect(noConsent.stdout).toContain("Evidence");
    expect(noConsent.stdout).toContain("Roots cannot guarantee");
    const yes = await roots(["auth", "optin", "codex", "chatgpt_login", "--i-understand"]);
    expect(yes.code).toBe(0);
    const status = await roots(["auth", "status"]);
    expect(status.stdout).toContain("(opted in)");
    expect((await roots(["auth", "optout", "codex", "chatgpt_login"])).code).toBe(0);
    const cl = await roots(["auth", "optin", "claude", "claude_code_login", "--i-understand"]);
    expect(cl.code).toBe(0);
    expect(cl.stdout).toContain("Anthropic");
  });

  test("setup without a terminal changes nothing", async () => {
    const before = (await roots(["auth", "status"])).stdout;
    const p = spawn(["setup", "claude"], {}, "pipe");
    p.stdin!.write("2\nyes\nyes\n");
    p.stdin!.end();
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toContain("in a terminal");
    expect((await roots(["auth", "status"])).stdout).toBe(before);
  });

  test("setup: anything but yes at the risk question records no opt-in and selects no method", async () => {
    const db = openDb(join(dataDir, "roots.db"));
    const repos = makeRepos(db);
    const config = new ConfigService(repos.instances, repos.prefs);
    const method = findAuthMethod("claude", "claude_code_login")!;
    for (const answer of ["", "y", "YES", "no", undefined]) {
      let asked = 0;
      const io = { ask: async () => (asked++, answer), askHidden: async () => "", print: () => {} };
      expect(await selectPlanLogin(config, "claude", method, io)).toBe(false);
      expect(asked).toBe(1);
      expect(config.getInstance("claude")!.authMethodId).toBe("anthropic_api_key");
      expect(config.getInstance("claude")!.optedInAuthMethods ?? []).toEqual([]);
    }
    db.sqlite.close();
  });

  test("agents set: claudeConfigDir and trustProjectMcp", async () => {
    const set = await roots(["agents", "set", "claude", "claudeConfigDir", "/tmp/cfg-x"]);
    expect(set.code).toBe(0);
    expect(set.stdout).toContain("/tmp/cfg-x");
    const db = openDb(join(dataDir, "roots.db"));
    expect(makeRepos(db).instances.list().find((i) => i.id === "claude")?.claudeConfigDir).toBe("/tmp/cfg-x");
    db.sqlite.close();
    const clear = await roots(["agents", "set", "claude", "claudeConfigDir", "-"]);
    expect(clear.code).toBe(0);
    expect(clear.stdout).toContain("cleared");
    expect((await roots(["agents", "set", "claude", "trustProjectMcp", "true"])).code).toBe(0);
    const bad = await roots(["agents", "set", "claude", "trustProjectMcp", "maybe"]);
    expect(bad.code).toBe(1);
    expect((await roots(["agents", "set", "claude", "nope", "x"])).code).toBe(1);
    expect((await roots(["agents", "set", "claude"])).stderr).toContain("Usage");
  });

  test("auth set-key rejects unknown secret names", async () => {
    const r = await roots(["auth", "set-key", "NOT_A_SECRET"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Known names");
  });

  test("non-TTY interactive launch fails cleanly", async () => {
    const r = await roots([]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("interactive terminal");
  });
});

describe("pickOption", () => {
  const opts = [
    { id: "a", label: "Allow", decision: "allow_once" as const },
    { id: "d", label: "Deny", decision: "deny" as const },
  ];
  test("unattended -> cancel, never an option", async () => {
    expect(await pickOption(opts, "t", false)).toBe("cancel");
    expect(await pickOption(opts, "t", true, async () => "1", false)).toBe("cancel"); // no tty
  });
  test("no explicit deny option: unclear answer cancels instead of falling back to opts[0]", async () => {
    const onlyAllow = [{ id: "a", label: "Allow", decision: "allow_once" as const }];
    expect(await pickOption(onlyAllow, "t", true, async () => "", true)).toBe("cancel");
    expect(await pickOption(onlyAllow, "t", true, async () => "9", true)).toBe("cancel");
  });
  test("interactive: number picks, junk takes the explicit deny option", async () => {
    expect(await pickOption(opts, "t", true, async () => "1", true)).toBe(opts[0]);
    expect(await pickOption(opts, "t", true, async () => "zzz", true)).toBe(opts[1]);
  });
});

describe("shared tools", () => {
  test("run --json prints events; --quiet prints nothing; bad --access is refused", async () => {
    const j = await roots(["run", "hi", "--agent", "mock-a", "--json"]);
    expect(j.code).toBe(0);
    const types = j.stdout.trim().split("\n").map((l) => JSON.parse(l).type);
    expect(types).toContain("message.delta");
    expect(types.at(-1)).toBe("turn.completed");
    const q = await roots(["run", "hi", "--agent", "mock-a", "--quiet"]);
    expect(q).toMatchObject({ code: 0, stdout: "" });
    expect((await roots(["run", "hi", "--access", "root"])).code).not.toBe(0);
  });

  test("mcp add, list, off, remove; a typed secret is refused", async () => {
    expect((await roots(["mcp", "add", "gh", "--command", "gh-mcp", "--env", "GITHUB_TOKEN", "--args", "--stdio"])).code).toBe(0);
    const bad = await roots(["mcp", "add", "bad", "--command", "x", "--env", "GITHUB_TOKEN=abc123"]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr + bad.stdout).not.toContain("abc123");
    expect((await roots(["mcp", "off", "gh"])).code).toBe(0);
    expect((await roots(["mcp"])).stdout).toMatch(/gh\s+off\s+everywhere\s+gh-mcp --stdio/);
    expect((await roots(["mcp", "remove", "gh"])).code).toBe(0);
    expect((await roots(["mcp"])).stdout).toContain("No shared MCP servers");
  });

  test("schedule add warns about its access level and lists", async () => {
    const r = await roots(["schedule", "add", "every 2h", "look around", "--agent", "mock-a"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("can only read");
    expect((await roots(["schedule"])).stdout).toContain("look around");
    expect((await roots(["schedule", "add", "sometimes", "x"])).code).not.toBe(0);
  });

  test("sessions show, export and delete", async () => {
    await roots(["run", "hello there", "--agent", "mock-a", "--quiet"]);
    const [s] = JSON.parse((await roots(["sessions", "--json"])).stdout);
    expect((await roots(["sessions", "show", s.id])).stdout).toContain("hello there");
    expect((await roots(["sessions", "export", s.id, "--output", "o.md"])).code).toBe(0);
    expect((await roots(["sessions", "export", s.id, "--output", "o.md"])).code).not.toBe(0);
    expect((await roots(["sessions", "delete", s.id])).code).not.toBe(0);
    expect((await roots(["sessions", "delete", s.id, "--yes"])).code).toBe(0);
    expect(JSON.parse((await roots(["sessions", "--json"])).stdout)).toEqual([]);
  }, 20000);

  test("usage, tasks and doctor run on an empty installation", async () => {
    expect((await roots(["usage"])).stdout).toContain("No usage");
    expect((await roots(["tasks"])).stdout).toContain("off");
    expect((await roots(["tasks", "on"])).stdout).toContain("on");
    const d = await roots(["doctor"]);
    expect(d.code).toBe(0);
    expect(d.stdout).toContain("no damage found");
  });
});
