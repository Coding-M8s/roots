/**
 * OpenCode driver: `opencode acp`. OpenCode drives whatever provider credentials it holds, including
 * Claude Pro/Max OAuth, ChatGPT plan and Copilot logins, so Roots gates EVERY session creation, model
 * switch and turn on the effective model's provider (`provider/model` id) and that provider's auth type
 * from `opencode auth list` (never auth.json):
 *   - anthropic + OAuth: always refused (restricted).
 *   - any other OAuth/unknown-type login: refused unless the instance opted in to `opencode_oauth_providers`.
 *   - API-key, env-key, local (ollama) and OpenCode's own (zen/free) models: allowed.
 * Billing mode stays "unknown" because it depends on the chosen provider.
 */
import { tmpdir } from "node:os";
import { AUTH_METHODS, defaultAuthMethodId, evaluateOpencodeModel, parseOpencodeAuthList, type OpencodeCredential } from "../../core/compliance.ts";
import type { AgentInstanceConfig, DriverContext, DriverDefinition, ModelInfo } from "../../core/types.ts";
import { AcpAdapter } from "../acp/adapter.ts";
import { runCommand, stripAnsi } from "../util.ts";
import { askEnv } from "./permissions.ts";

export const BLOCKED_MODEL_NOTE = "(blocked: subscription login)";

export interface OpencodeDeps {
  /** Test seam: returns the stdout of `opencode auth list`. */
  runAuthList?: (exe: string, env: Record<string, string | undefined>) => Promise<string>;
  /** Test seam: returns the stdout of `opencode debug agents --standalone`. */
  runAgentList?: (exe: string, env: Record<string, string | undefined>) => Promise<string>;
}

/** Runs outside the project, with a private server: the shared background one ignores this environment. */
async function defaultAgentList(exe: string, env: Record<string, string | undefined>): Promise<string> {
  const r = await runCommand([exe, "debug", "agents", "--standalone"], { env, timeoutMs: 30000, cwd: tmpdir() });
  if (r.timedOut || r.code !== 0) throw new Error(`\`opencode debug agents\` failed (exit ${r.code ?? "timeout"})`);
  return r.stdout;
}

async function defaultAuthList(exe: string, env: Record<string, string | undefined>): Promise<string> {
  // JSON first (OpenCode 2.6+). It lists the login method only, never a secret. Older versions print text.
  const j = await runCommand([exe, "auth", "list", "--format", "json"], { env, timeoutMs: 15000 });
  if (!j.timedOut && j.code === 0 && /^\s*\[/.test(j.stdout)) return j.stdout;
  const r = await runCommand([exe, "auth", "list"], { env, timeoutMs: 15000 });
  if (r.timedOut || r.code !== 0) throw new Error(`\`opencode auth list\` failed (exit ${r.code ?? "timeout"})`);
  return r.stdout + r.stderr;
}

/** How long the account label and the model gate of one turn share a read of `opencode auth list`. */
const SHARE_MS = 2000;

/** Parse `opencode models`: one `provider/model` id per line. */
export function parseOpencodeModels(out: string): ModelInfo[] {
  return stripAnsi(out)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[\w.\-]+\/\S+$/.test(l))
    .map((id) => ({ id, displayName: id }));
}

export function createOpencodeAdapter(
  instance: AgentInstanceConfig,
  ctx: DriverContext,
  overrides: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {},
  deps: OpencodeDeps = {},
) {
  const exeOf = () => instance.executable ?? "opencode";
  const read = async (): Promise<OpencodeCredential[]> => {
    const exe = Bun.which(exeOf()) ?? exeOf();
    return parseOpencodeAuthList(await (deps.runAuthList ?? defaultAuthList)(exe, instance.env ?? {}));
  };
  // The account label and the model gate of one turn share one read. The window is short on purpose: the next turn reads fresh.
  let recent: { at: number; p: Promise<OpencodeCredential[]> } | undefined;
  const credentials = (): Promise<OpencodeCredential[]> => {
    if (recent && Date.now() - recent.at < SHARE_MS) return recent.p;
    const mine = { at: Date.now(), p: read() };
    recent = mine;
    mine.p.catch(() => { if (recent === mine) recent = undefined; });
    return mine.p;
  };
  return new AcpAdapter({
    driverId: "opencode",
    instance,
    ctx,
    executables: ["opencode"],
    command: (exe) => ({ command: exe, args: ["acp", ...(instance.args ?? [])] }),
    buildEnv: () => ({}),
    sessionEnv: () => {
      const exe = Bun.which(exeOf()) ?? exeOf();
      const env = instance.env ?? {};
      return askEnv((extra) => (deps.runAgentList ?? defaultAgentList)(exe, { ...env, ...extra }), env.OPENCODE_CONFIG_CONTENT ?? process.env.OPENCODE_CONFIG_CONTENT);
    },
    // No ACP authenticate: the advertised "opencode-login" method just says
    // "run `opencode auth login` in the terminal".
    cliModels: async (exe, env) => {
      const r = await runCommand([exe, "models"], { env, timeoutMs: 30000 });
      return parseOpencodeModels(r.stdout);
    },
    gateModel: async (modelId) => {
      let creds: OpencodeCredential[];
      try {
        creds = await credentials();
      } catch (e) {
        // Fail closed: without the auth list we cannot prove the provider is not a subscription login.
        return `Cannot verify OpenCode's provider login type, so Roots refuses to run: ${e instanceof Error ? e.message : String(e)}`;
      }
      const g = evaluateOpencodeModel(instance, modelId, creds);
      return g.allowed ? null : g.reason;
    },
    account: async () => {
      // e.g. "Logins: openrouter key · openai plan login (not used)". Names and methods only, never a secret.
      const creds = await credentials();
      if (!creds.length) return { label: "No logins: free OpenCode models only" };
      const kind = { api: "key", oauth: "plan login", env: "env key", other: "login" } as const;
      const parts = creds.map((c) => `${c.provider} ${kind[c.type]}${evaluateOpencodeModel(instance, `${c.provider}/x`, creds).allowed ? "" : " (not used)"}`);
      return { label: `Logins: ${[...new Set(parts)].join(" · ")}` };
    },
    annotateModels: async (models) => {
      const creds = await credentials();
      return models.map((m) => {
        const g = evaluateOpencodeModel(instance, m.id, creds);
        return g.allowed ? m : { ...m, description: [m.description, BLOCKED_MODEL_NOTE].filter(Boolean).join(" ") };
      });
    },
    ...overrides,
  });
}

export const opencodeDriver: DriverDefinition = {
  id: "opencode",
  displayName: "OpenCode",
  executables: ["opencode"],
  authMethods: AUTH_METHODS.opencode,
  defaultAuthMethodId: defaultAuthMethodId("opencode"),
  createAdapter: (instance, ctx) => createOpencodeAdapter(instance, ctx),
};
