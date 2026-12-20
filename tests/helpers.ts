import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "../src/config/config.ts";
import { RootsController, type ControllerNotification } from "../src/core/controller.ts";
import { AdapterRegistry, DriverRegistry, InstanceRegistry } from "../src/core/registry.ts";
import { createMockDriver, type MockOptions } from "../src/core/testing/mock-adapter.ts";
import type { AgentEvent } from "../src/core/types.ts";
import { openDb } from "../src/storage/db.ts";
import { makeRepos } from "../src/storage/repositories.ts";

export const tempDbPath = () => join(mkdtempSync(join(tmpdir(), "roots-test-")), "roots.db");

export function makeApp(opts: { dbPath?: string; mocks?: Record<string, MockOptions>; instances?: string[] } = {}) {
  const db = openDb(opts.dbPath ?? ":memory:");
  const repos = makeRepos(db);
  for (const id of opts.instances ?? ["mock-a", "mock-b"]) {
    if (!repos.instances.list().some((i) => i.id === id)) repos.instances.upsert({ id, driverId: "mock", displayName: id });
  }
  const config = new ConfigService(repos.instances, repos.prefs);
  const mock = createMockDriver(opts.mocks);
  const drivers = new DriverRegistry([mock.def]);
  const instances = new InstanceRegistry(config);
  const adapters = new AdapterRegistry(drivers, instances, { getSecret: async () => undefined, dataDir: tmpdir(), log: () => {} });
  const ctl = new RootsController({ repos, config, instances, adapters, gitSummary: async () => "" });
  const events: AgentEvent[] = [];
  ctl.subscribe((n: ControllerNotification) => { if (n.kind === "event") events.push(n.event); });
  return { db, repos, config, ctl, mock, events, adapter: (id: string) => { adapters.get(id); return mock.adapters.get(id)!; } };
}

export async function waitFor(cond: () => boolean, ms = 2000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("waitFor timeout");
    await Bun.sleep(5);
  }
}
