/**
 * Live smoke test for one adapter.
 *   bun scripts/smoke-adapter.ts <instanceId|driverId> "<prompt>" [--model <id>] [--auth <methodId>]
 * Runs in a temp dir. Never approves permissions (denies them). Secrets come from env only.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allDrivers } from "../src/harnesses/index.ts";
import type { AgentInstanceConfig, DriverId } from "../src/core/types.ts";

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv.splice(i, 2)[1] : undefined;
};
const model = flag("--model");
const auth = flag("--auth");
const [instanceId, prompt] = argv;
if (!instanceId || !prompt) {
  console.error('usage: bun scripts/smoke-adapter.ts <driverId> "<prompt>" [--model id] [--auth methodId]');
  process.exit(2);
}
const driver = allDrivers.find((d) => d.id === (instanceId as DriverId));
if (!driver) throw new Error(`unknown driver ${instanceId}`);

const dataDir = await mkdtemp(join(tmpdir(), "roots-smoke-data-"));
const cwd = await mkdtemp(join(tmpdir(), "roots-smoke-cwd-"));
const instance: AgentInstanceConfig = {
  id: instanceId,
  driverId: driver.id,
  displayName: driver.displayName,
  authMethodId: auth ?? driver.defaultAuthMethodId,
};
const ctx = { dataDir, log: (m: string) => console.error("[log]", m), getSecret: async (n: string) => process.env[n] };
const adapter = driver.createAdapter(instance, ctx);
const short = (v: unknown) => JSON.stringify(v).slice(0, 400);
const t0 = Date.now();
let ok = false;
try {
  console.log("detect       ", short(await adapter.detect()));
  const st = await adapter.getAuthStatus();
  console.log("authStatus   ", short(st));
  if (!st.ready) throw new Error(`auth not ready: ${st.blockedReason ?? st.detail}`);
  console.log("capabilities ", short(await adapter.getCapabilities()));
  const models = await adapter.listModels();
  console.log("models       ", models.length, short(models.slice(0, 5).map((m) => m.id)));
  const session = await adapter.createSession({ rootsSessionId: "smoke", cwd, modelId: model });
  console.log("session      ", session.nativeSessionId, "model=", session.modelId);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 120000);
  for await (const ev of adapter.execute(session, { turnId: "t1", prompt }, ac.signal)) {
    const { rootsSessionId, instanceId: _i, nativeSessionId, turnId, ts, ...rest } = ev as any;
    console.log("event        ", short(rest));
    if (ev.type === "permission.requested") {
      const deny = ev.options.find((o) => o.decision === "deny") ?? ev.options.find((o) => o.decision === "cancel");
      if (deny) await adapter.respondToPermission!(ev.requestId, deny.id);
    }
    if (ev.type === "turn.completed") ok = true;
  }
  clearTimeout(timer);
} catch (e) {
  console.log("ERROR        ", e instanceof Error ? e.message : String(e));
} finally {
  await adapter.dispose();
  await rm(dataDir, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
}
console.log(ok ? "SMOKE OK" : "SMOKE FAILED", `${Date.now() - t0}ms`);
process.exit(ok ? 0 : 1);
