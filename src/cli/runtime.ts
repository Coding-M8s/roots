/**
 * Shared bootstrap for interactive and non-interactive commands.
 * Everything goes through createController / ConfigService.
 */
import { join } from "node:path";
import { createController, type RootsController } from "../core/controller.ts";
import { createMockDriver, type MockScript } from "../core/testing/mock-adapter.ts";
import type { DriverDefinition } from "../core/types.ts";
import { restore, save } from "../core/checkpoints.ts";
import { McpStore, resolveMcp } from "../core/mcp.ts";
import { setHostProviders, type HostMap } from "../core/hosting.ts";
import { tasksServer } from "./tasks.ts";
import { openDb, resolveDataDir } from "../storage/db.ts";
import { makeRepos } from "../storage/repositories.ts";
import { SecretStore } from "../config/secrets.ts";

export interface Runtime {
  controller: RootsController;
  dataDir: string;
  dbPath: string;
  secrets: SecretStore;
}

/**
 * Test hook: swap real drivers for the deterministic mock driver.
 * Requires BOTH ROOTS_TEST_MOCK=1 and NODE_ENV=test so it cannot trigger by accident.
 */
export const mockHookEnabled = () => process.env.ROOTS_TEST_MOCK === "1" && process.env.NODE_ENV === "test";

async function loadRealDrivers(): Promise<DriverDefinition[]> {
  try {
    // @ts-ignore harness index is owned by another module and may not exist yet
    const mod = await import("../harnesses/index.ts");
    return (mod.allDrivers ?? []) as DriverDefinition[];
  } catch {
    return [];
  }
}

/**
 * `agents: true` runs cheap detection (`--version`) for every agent. Default is off: commands such as
 * `roots sessions` / `roots auth` must not spawn any agent process. Auth status and model lists are never
 * probed here; callers ask the controller for the specific agent they need (probeAgent).
 */
export async function createRuntime(opts: { agents?: boolean } = {}): Promise<Runtime> {
  const dataDir = resolveDataDir();
  const dbPath = join(dataDir, "roots.db");
  let drivers: DriverDefinition[];
  if (mockHookEnabled()) {
    // Seed mock instances (and hide built-ins that have no driver) directly in the DB.
    const db = openDb(dbPath);
    const repos = makeRepos(db);
    const existing = new Set(repos.instances.list().map((i) => i.id));
    for (const id of ["mock-a", "mock-b"]) {
      if (!existing.has(id)) repos.instances.upsert({ id, driverId: "mock", displayName: id === "mock-a" ? "Mock A" : "Mock B" });
    }
    for (const id of ["claude", "codex", "cursor", "grok", "opencode", "antigravity"] as const) {
      if (!existing.has(id)) repos.instances.upsert({ id, driverId: id, displayName: id, enabled: false });
    }
    db.sqlite.close();
    let script: MockScript | undefined;
    try { script = process.env.ROOTS_TEST_MOCK_SCRIPT ? JSON.parse(process.env.ROOTS_TEST_MOCK_SCRIPT) : undefined; } catch { /* ignore */ }
    const authReady = process.env.ROOTS_TEST_MOCK_AUTH_READY !== "0";
    const mock = createMockDriver({ "mock-a": { script, authReady }, "mock-b": { script, authReady } });
    drivers = [mock.def];
  } else {
    drivers = await loadRealDrivers();
  }
  const controller = createController({
    drivers, dbPath,
    services: ({ repos, secrets }) => ({
      checkpoint: async (cwd, sid, label) => (repos.prefs.get<boolean>("checkpoints") === false ? undefined : save(cwd, sid, label)),
      restoreCheckpoint: async (cwd, sid, id) => (await restore(cwd, id, { sessionId: sid })).safety,
      mcpServers: async (s) => {
        const r = await resolveMcp(new McpStore(repos.prefs).forProject(s.homePath ?? s.projectPath), (n) => secrets.get(n));
        // Only main sessions: a task must not start more tasks.
        if (s.kind === "main" && repos.prefs.get<boolean>("tasks") === true) r.servers.push(tasksServer(s.id, dataDir));
        return r;
      },
    }),
  });
  setHostProviders(() => controller.config.preferences.get<HostMap>("hostProviders"));
  if (opts.agents) await controller.init();
  return { controller, dataDir, dbPath, secrets: new SecretStore() };
}
