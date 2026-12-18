/**
 * Grok Build driver: `grok agent stdio` (documented ACP server).
 *
 * Auth isolation (verified against grok 1.0.92):
 *  - Grok keeps its login in $GROK_HOME (default ~/.grok) and advertises a
 *    "cached_token" ACP auth method only when that login exists.
 *  - xai_api_key: run with GROK_HOME=<dataDir>/grok-home/<instance> (empty, Roots-owned)
 *    and a private --leader-socket inside it, so the user's stored login and the
 *    default shared leader (~/.grok/leader.sock) are never used. XAI_API_KEY is
 *    passed via child env. We never call ACP authenticate in this mode.
 *    Limitation: whether `grok agent stdio` accepts XAI_API_KEY without an
 *    authenticate call could not be live-verified without a key.
 *  - grok_login (unclear compliance, opt-in only): default home; ACP
 *    authenticate("cached_token") uses Grok's own cache. XAI_API_KEY is stripped.
 */
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AUTH_METHODS, checkAuthAllowed, defaultAuthMethodId } from "../../core/compliance.ts";
import type { AgentInstanceConfig, DriverContext, DriverDefinition, ModelInfo } from "../../core/types.ts";
import { AcpAdapter } from "../acp/adapter.ts";
import { runCommand, stripAnsi } from "../util.ts";

export function grokHome(ctx: DriverContext, instanceId: string): string {
  return join(ctx.dataDir, "grok-home", instanceId);
}

/** Parse `grok models` output (one model per line, id first). */
export function parseGrokModels(out: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const raw of stripAnsi(out).split("\n")) {
    const line = raw.trim();
    const m = /^([A-Za-z0-9][\w.\-:/]*)(?:\s+[-–]\s+(.+))?$/.exec(line);
    if (!m || /^(available|models?|loading)/i.test(line)) continue;
    models.push({ id: m[1], displayName: m[2] ?? m[1] });
  }
  return models;
}

export function createGrokAdapter(instance: AgentInstanceConfig, ctx: DriverContext, overrides: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {}) {
  const home = grokHome(ctx, instance.id);
  const isKey = (id: string) => id === "xai_api_key";
  return new AcpAdapter({
    driverId: "grok",
    instance,
    ctx,
    executables: ["grok"],
    prepare: async (method) => {
      if (isKey(method.id)) {
        await mkdir(home, { recursive: true, mode: 0o700 });
        await chmod(home, 0o700).catch(() => {});
      }
    },
    command: (exe) => ({
      command: exe,
      args: ["agent", "stdio", ...(instance.args ?? [])].concat(
        // Private leader socket only in isolated (api-key) mode.
        (() => {
          const g = checkAuthAllowed(instance);
          return g.allowed && isKey(g.method.id);
        })()
          ? ["--leader-socket", join(home, "leader.sock")]
          : [],
      ),
    }),
    buildEnv: ({ method, secret }) =>
      isKey(method.id)
        ? { GROK_HOME: home, XAI_API_KEY: secret, GROK_CODE_XAI_API_KEY: secret }
        : { XAI_API_KEY: undefined, GROK_CODE_XAI_API_KEY: undefined },
    acpAuthMethodId: (method) => (method.id === "grok_login" ? "cached_token" : undefined),
    loginCheck: async () => ({
      ready: true,
      detail: "Grok login verified on first prompt (run `grok login` in your terminal if it fails)",
    }),
    cliModels: async (exe, env) => {
      const r = await runCommand([exe, "models"], { env, timeoutMs: 20000 });
      return parseGrokModels(r.stdout);
    },
    ...overrides,
  });
}

export const grokDriver: DriverDefinition = {
  id: "grok",
  displayName: "Grok Build",
  executables: ["grok"],
  authMethods: AUTH_METHODS.grok,
  defaultAuthMethodId: defaultAuthMethodId("grok"),
  createAdapter: (instance, ctx) => createGrokAdapter(instance, ctx),
};
