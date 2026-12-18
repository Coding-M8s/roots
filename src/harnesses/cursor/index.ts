/**
 * Cursor driver: `cursor-agent acp` (documented ACP server). Cursor was renamed Grok Build on 2026-11-30;
 * the driver id stays `cursor`.
 *
 * Auth:
 *  - cursor_api_key is the default. cursor_login is unclear (opt-in): the docs that allowed it are gone.
 *  - cursor_login: Cursor's own stored login. Roots never reads it; we only call
 *    ACP `authenticate({methodId:"cursor_login"})`. CURSOR_API_KEY / CURSOR_AUTH_TOKEN*
 *    are stripped from the child env so there is no silent switch to a key.
 *  - cursor_api_key: CURSOR_API_KEY passed via child env only. No ACP authenticate.
 *    Cursor offers no documented way to isolate its stored login, and neither `status` nor ACP
 *    `initialize` reveals which credential wins (verified live: a bogus key still reports the stored
 *    login). So after connecting we run `cursor-agent status` with the same env and REFUSE when a
 *    stored (non-API-key) login is present: no silent fallback to the stored login.
 */
import { AUTH_METHODS, defaultAuthMethodId } from "../../core/compliance.ts";
import type { AgentInstanceConfig, DriverContext, DriverDefinition, ModelInfo } from "../../core/types.ts";
import { AcpAdapter } from "../acp/adapter.ts";
import { runCommand, stripAnsi } from "../util.ts";

/** Pure: decide from `cursor-agent status` text whether cursor_api_key is unambiguous. null = OK. */
export function cursorApiKeyMismatch(statusOutput: string): string | null {
  const out = stripAnsi(statusOutput);
  if (/not logged in|logged out|please log in|not authenticated/i.test(out)) return null; // key is the only credential
  if (/api[ _-]?key/i.test(out)) return null; // status reports key auth
  if (/logged in/i.test(out)) {
    return "Cursor has a stored login on this machine and Roots cannot confirm CURSOR_API_KEY is the credential in use, so it refuses to run (it would risk billing the stored account instead). Run `cursor-agent logout`, or switch this instance to the cursor_login method.";
  }
  return null;
}

/** Parse `cursor-agent models` output: lines like `gpt-5.3-codex - Codex 5.3 (default)`. */
export function parseCursorModels(out: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const raw of stripAnsi(out).split("\n")) {
    const m = /^\s*([A-Za-z0-9][\w.\-\[\]=,:/]*) - (.+?)\s*$/.exec(raw);
    if (!m) continue;
    const isDefault = /\((default|current[^)]*)\)/i.test(m[2]);
    models.push({ id: m[1], displayName: m[2].replace(/\s*\((default|current[^)]*)\)/i, ""), isDefault });
  }
  return models;
}

export function createCursorAdapter(instance: AgentInstanceConfig, ctx: DriverContext, overrides: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {}) {
  return new AcpAdapter({
    driverId: "cursor",
    instance,
    ctx,
    executables: ["cursor-agent", "agent"],
    command: (exe) => ({ command: exe, args: ["acp", ...(instance.args ?? [])] }),
    buildEnv: ({ method, secret }) => ({
      CURSOR_API_KEY: method.id === "cursor_api_key" ? secret : undefined,
      CURSOR_AUTH_TOKEN: undefined,
      CURSOR_AUTH_TOKEN_FILE: undefined,
    }),
    acpAuthMethodId: (method) => (method.id === "cursor_login" ? "cursor_login" : undefined),
    missingSecretHint: (method) =>
      method.id === "cursor_api_key"
        ? `To use your Cursor login instead, run \`roots auth use ${instance.id} cursor_login --confirm-billing-change\` and then \`roots auth optin ${instance.id} cursor_login\`.`
        : undefined,
    loginCheck: async (exe, env) => {
      const r = await runCommand([exe, "status"], { env, timeoutMs: 15000 });
      const out = stripAnsi(r.stdout + r.stderr);
      if (/not logged in|logged out|please log in|run .*login/i.test(out)) {
        return { ready: false, detail: "Not signed in. Run `cursor-agent login` in your terminal." };
      }
      if (/logged in/i.test(out)) return { ready: true, detail: "Signed in (cursor_login)" };
      return { ready: false, detail: `Could not confirm login (exit ${r.code}).` };
    },
    verifyAuth: async (exe, env, method) => {
      if (method.id !== "cursor_api_key") return null;
      const r = await runCommand([exe, "status"], { env, timeoutMs: 15000 });
      return cursorApiKeyMismatch(r.stdout + r.stderr);
    },
    cliModels: async (exe, env) => {
      const r = await runCommand([exe, "models"], { env, timeoutMs: 20000 });
      return parseCursorModels(r.stdout);
    },
    ...overrides,
  });
}

export const cursorDriver: DriverDefinition = {
  id: "cursor",
  displayName: "Grok Build (Cursor)",
  executables: ["cursor-agent", "agent"],
  authMethods: AUTH_METHODS.cursor,
  defaultAuthMethodId: defaultAuthMethodId("cursor"),
  createAdapter: (instance, ctx) => createCursorAdapter(instance, ctx),
};
