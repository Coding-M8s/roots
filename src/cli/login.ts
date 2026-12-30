/** Sign-in commands of the agents. Roots only starts the agent's own command. It never reads or stores what the person types. */
import type { RootsController, AgentView } from "../core/controller.ts";
import { findAuthMethod } from "../core/compliance.ts";
import type { AgentInstanceConfig, DriverId } from "../core/types.ts";
import { buildLoginEnv } from "../harnesses/claude/adapter.ts";
import { accountText, findAgent } from "./format.ts";

/** Arguments after the executable. */
export const LOGIN_ARGS: Partial<Record<DriverId, string[]>> = {
  claude: ["auth", "login"],
  codex: ["login"],
  opencode: ["auth", "login"],
  grok: ["login"],
  cursor: ["login"],
  antigravity: ["login"],
};

export interface SignIn { argv: string[]; env: Record<string, string> }

/** The command and env that sign in to an agent, with the account folder from its settings. Undefined: no known command or no program. */
export function signInCommand(inst: Pick<AgentInstanceConfig, "driverId" | "env" | "claudeConfigDir" | "codexHome" | "executable">, found?: string, base: NodeJS.ProcessEnv = process.env): SignIn | undefined {
  const args = LOGIN_ARGS[inst.driverId];
  const exe = inst.executable ?? found;
  if (!args || !exe) return undefined;
  let env: Record<string, string>;
  if (inst.driverId === "claude") env = buildLoginEnv(inst, base);
  else {
    env = {};
    for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
    Object.assign(env, inst.env);
    if (inst.driverId === "codex" && inst.codexHome) env.CODEX_HOME = inst.codexHome;
  }
  return { argv: [exe, ...args], env };
}

/** The command as a person would type it, for screens. */
export function signInShown(c: SignIn, inst: Pick<AgentInstanceConfig, "claudeConfigDir" | "codexHome" | "driverId">): string {
  const dir = inst.driverId === "claude" ? ["CLAUDE_CONFIG_DIR", inst.claudeConfigDir] : inst.driverId === "codex" ? ["CODEX_HOME", inst.codexHome] : [];
  return `${dir[1] ? `${dir[0]}=${dir[1]} ` : ""}${c.argv.join(" ")}`;
}

export interface LoginRow {
  state: "ready" | "signin" | "missing" | "key" | "blocked" | "error" | "checking";
  /** Short text for a row. */
  text: string;
  /** Longer help for a dim line. */
  detail?: string;
  /** Enter may start the sign-in command. */
  run: boolean;
}

export function loginRow(a: AgentView): LoginRow {
  if (!a.allowed) return { state: "blocked", text: "blocked", detail: a.blockedReason, run: false };
  if (a.error) return { state: "error", text: "error", detail: a.error, run: false };
  if (a.availability && !a.availability.installed) return { state: "missing", text: "not installed", detail: a.availability.error ?? `Install ${a.displayName}, then run /login again.`, run: false };
  if (!a.availability || !a.auth) return { state: "checking", text: "checking …", run: false };
  if (a.auth.ready) return { state: "ready", text: ["signed in", accountText(a.auth)].filter(Boolean).join(" · "), run: true };
  const secret = findAuthMethod(a.driverId as DriverId, a.auth.methodId)?.secretName;
  if (secret) return { state: "key", text: "key missing", detail: `Connect it with: roots setup ${a.instanceId}`, run: false };
  return { state: "signin", text: "not signed in", detail: a.auth.detail, run: true };
}

/** Run a command on the person's terminal. Resolves with the exit code, or an error text. */
export async function runInherited(c: SignIn): Promise<{ code: number } | { error: string }> {
  try {
    const p = Bun.spawn(c.argv, { env: c.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return { code: await p.exited };
  } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
}

/** Text of the new state of one agent, for a dim line. */
export function signInResult(a: AgentView | undefined, r: { code: number } | { error: string }): string {
  if (!a) return "Unknown agent.";
  const row = loginRow(a);
  const ran = "error" in r ? ` (could not start: ${r.error})` : r.code ? ` (the command exited with code ${r.code})` : "";
  return `${a.displayName}: ${row.state === "ready" ? row.text : row.text + (row.detail && row.state !== "signin" ? `. ${row.detail}` : "")}${ran}`;
}

/**
 * Sign in to one agent. `suspend` hands the terminal to the command (in the app: Ink's suspendTerminal). Returns a line for the person.
 */
export async function signInAgent(ctl: RootsController, id: string, suspend: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()): Promise<string> {
  const a = findAgent(ctl.getState(), id);
  const inst = ctl.config.getInstance(id);
  if (!a || !inst) return `Unknown agent "${id}".`;
  const row = loginRow(a);
  if (!row.run) return `${a.displayName}: ${row.text}${row.detail ? `. ${row.detail}` : ""}`;
  const cmd = signInCommand(inst, a.availability?.executablePath);
  if (!cmd) return `${a.displayName} has no sign-in command.`;
  const r = await suspend(async () => {
    process.stdout.write(`\nSigning in to ${a.displayName}: ${signInShown(cmd, inst)}\n\n`);
    return runInherited(cmd);
  });
  await ctl.probeAgent(id);
  return signInResult(findAgent(ctl.getState(), id), r);
}

/** One short line per agent, for /agents and roots login. */
export function agentLines(agents: AgentView[], active?: string | null): string {
  const w = Math.max(0, ...agents.map((a) => a.displayName.length));
  return agents.map((a) => {
    const r = loginRow(a);
    const text = r.state === "ready" || r.state === "checking" || !r.detail ? r.text : `${r.text}: ${r.detail}`;
    const line = `${a.instanceId === active ? "*" : " "} ${a.displayName.padEnd(w)}  ${text}`;
    return line.length > 110 ? line.slice(0, 109) + "…" : line;
  }).join("\n");
}
