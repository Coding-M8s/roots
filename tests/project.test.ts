import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCommand, loadProject, projectCommandsHash, runCommand } from "../src/core/project.ts";

const dirs: string[] = [];
const mk = (cfg?: unknown) => {
  const d = mkdtempSync(join(tmpdir(), "roots-proj-")); dirs.push(d);
  if (cfg !== undefined) writeFileSync(join(d, "roots.json"), typeof cfg === "string" ? cfg : JSON.stringify(cfg));
  return d;
};
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("loadProject", () => {
  test("absent file is undefined", async () => expect(await loadProject(mk())).toBeUndefined());
  test("loads, finds commands, hashes", async () => {
    const d = mk({ commands: [{ name: "dev", run: "bun run dev", description: "x", onWorktree: true }, { name: "test", run: "bun test" }], worktree: { default: true, base: "main" } });
    const p = (await loadProject(d))!;
    expect(p.path).toBe(join(d, "roots.json"));
    expect(findCommand(p.config, "dev")!.run).toBe("bun run dev");
    expect(findCommand(p.config, "nope")).toBeUndefined();
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/);
  });
  test("hash tracks what runs, not description or order", async () => {
    const a = projectCommandsHash([{ name: "a", run: "x" }, { name: "b", run: "y", description: "d" }]);
    expect(projectCommandsHash([{ name: "b", run: "y" }, { name: "a", run: "x" }])).toBe(a);
    expect(projectCommandsHash([{ name: "a", run: "x2" }, { name: "b", run: "y" }])).not.toBe(a);
    expect(projectCommandsHash([{ name: "a", run: "x", onWorktree: true }, { name: "b", run: "y" }])).not.toBe(a);
  });
  test("unknown keys are rejected and named; no access or MCP settings exist", async () => {
    await expect(loadProject(mk({ commands: [], permissions: "full", mcpServers: {} }))).rejects.toThrow(/unknown keys "permissions", "mcpServers"/);
    await expect(loadProject(mk({ commands: [{ name: "a", run: "x", sandbox: false }] }))).rejects.toThrow('unknown key "sandbox" at commands.0');
    await expect(loadProject(mk({ worktree: { base: "main", mcp: 1 } }))).rejects.toThrow('"mcp"');
    await expect(loadProject(mk({ worktree: { base: "--x" } }))).rejects.toThrow("must not start");
  });
  test("bad JSON, bad names, duplicates", async () => {
    await expect(loadProject(mk("{nope"))).rejects.toThrow("not valid JSON");
    await expect(loadProject(mk({ commands: [{ name: "bad name", run: "x" }] }))).rejects.toThrow("commands.0.name");
    await expect(loadProject(mk({ commands: [{ name: "a", run: "" }] }))).rejects.toThrow("commands.0.run");
    await expect(loadProject(mk({ commands: [{ name: "a", run: "x" }, { name: "a", run: "y" }] }))).rejects.toThrow('used twice');
  });
});

describe("runCommand", () => {
  test("streams merged output and returns the exit code", async () => {
    const d = mk(); let out = "";
    const code = await runCommand(d, { run: "echo hi; echo err >&2; pwd; exit 3" }, { onOutput: (c) => { out += c; } });
    expect(code).toBe(3);
    expect(out).toContain("hi"); expect(out).toContain("err"); expect(out).toContain(d.split("/").pop()!);
  });
  test("abort kills the whole process group", async () => {
    const d = mk(); const marker = join(d, "child-alive");
    const ac = new AbortController();
    const started = Date.now();
    const p = runCommand(d, { run: `(sleep 30; touch ${marker}) & sleep 30` }, { signal: ac.signal });
    await Bun.sleep(300);
    ac.abort();
    const code = await p;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(code).toBe(143);
    expect(Bun.spawnSync(["pgrep", "-f", `touch ${marker}`]).stdout.toString().trim()).toBe("");
  });
  test("SIGTERM-proof commands are killed after 3s; pre-aborted never starts", async () => {
    const d = mk(); const ac = new AbortController();
    const p = runCommand(d, { run: "trap '' TERM; while true; do sleep 1; done" }, { signal: ac.signal });
    await Bun.sleep(300); ac.abort();
    const t = Date.now();
    expect(await p).toBe(137);
    expect(Date.now() - t).toBeGreaterThan(2500);
    const pre = new AbortController(); pre.abort();
    expect(await runCommand(d, { run: `touch ${join(d, "x")}` }, { signal: pre.signal })).toBe(130);
  }, 15000);
});
