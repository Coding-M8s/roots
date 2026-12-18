/**
 * Grok Build driver: `grok agent stdio` (documented ACP server). Checked against grok 1.0.116 and
 * https://docs.grok.com/build/cli/headless-scripting.
 *
 * Auth:
 *  - Grok keeps its login in $GROK_HOME (default ~/.grok). Its ACP `initialize` advertises "grok.com"
 *    (opens a browser login: Roots never calls it), "xai.api_key" and, when a login exists, "cached_token".
 *  - xai_api_key: run with GROK_HOME=<dataDir>/grok-home/<instance> (empty, Roots-owned) and a private
 *    --leader-socket inside it, so the stored login and the shared leader (~/.grok/leader.sock) are never
 *    used. XAI_API_KEY goes in the child env. Roots calls authenticate("xai.api_key", {headless: true}) when
 *    advertised, and continues without it when not. An empty GROK_HOME still loads MCP servers, hooks, rules,
 *    skills and agents from the user's Claude and Cursor config, so the ten GROK_{CLAUDE,CURSOR}_*_ENABLED
 *    switches are set to "0" in this mode only. Claude plugins and ~/.agents skills still load (no switch found).
 *  - grok_login (unclear compliance, opt-in only): default home; authenticate("cached_token", {headless: true})
 *    uses Grok's own cache. If that method is not advertised, Roots fails with a "run `grok login`" message.
 *    XAI_API_KEY is stripped.
 */
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AUTH_METHODS, checkAuthAllowed, defaultAuthMethodId } from "../../core/compliance.ts";
import type { AgentInstanceConfig, DriverContext, DriverDefinition, ModelInfo } from "../../core/types.ts";
import { AcpAdapter } from "../acp/adapter.ts";
import { runCommand, stripAnsi } from "../util.ts";

const NOT_SIGNED_IN = "Grok is not signed in. Run `grok login` in your terminal.";

/** Switches that stop Grok loading Claude and Cursor config (MCP servers, hooks, rules, skills, agents). */
const FOREIGN_CONFIG_OFF: Record<string, string> = Object.fromEntries(
  ["CLAUDE", "CURSOR"].flatMap((p) => ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"].map((k) => [`GROK_${p}_${k}_ENABLED`, "0"])),
);

export interface GrokDeps {
  /** Test seam: returns the output of `grok models`. */
  runModels?: (exe: string, env: Record<string, string | undefined>) => Promise<string>;
}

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

async function defaultModels(exe: string, env: Record<string, string | undefined>): Promise<string> {
  const r = await runCommand([exe, "models"], { env, timeoutMs: 20000 });
  return stripAnsi(r.stdout + r.stderr);
}

export function createGrokAdapter(
  instance: AgentInstanceConfig,
  ctx: DriverContext,
  overrides: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {},
  deps: GrokDeps = {},
) {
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
        ? { GROK_HOME: home, XAI_API_KEY: secret, GROK_CODE_XAI_API_KEY: secret, ...FOREIGN_CONFIG_OFF }
        : { XAI_API_KEY: undefined, GROK_CODE_XAI_API_KEY: undefined },
    // Never "grok.com": it opens a browser login.
    acpAuthMethodId: (method) =>
      isKey(method.id)
        ? { methodId: "xai.api_key", meta: { headless: true } }
        : method.id === "grok_login"
          ? { methodId: "cached_token", ifMissing: { fail: NOT_SIGNED_IN }, meta: { headless: true } }
          : undefined,
    loginCheck: async (exe, env) => {
      const out = await (deps.runModels ?? defaultModels)(exe, env);
      if (!out.trim()) return { ready: false, detail: "Could not check the Grok login: `grok models` returned nothing." };
      return /not authenticated/i.test(out) ? { ready: false, detail: NOT_SIGNED_IN } : { ready: true, detail: "Signed in (grok_login)" };
    },
    cliModels: async (exe, env) => {
      const r = await runCommand([exe, "models"], { env, timeoutMs: 20000 });
      return parseGrokModels(r.stdout);
    },
    ...overrides,
  });
}

export const grokDriver: DriverDefinition = {
  id: "grok",
  displayName: "Grok Build (xAI CLI)",
  executables: ["grok"],
  authMethods: AUTH_METHODS.grok,
  defaultAuthMethodId: defaultAuthMethodId("grok"),
  createAdapter: (instance, ctx) => createGrokAdapter(instance, ctx),
};
