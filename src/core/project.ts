import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { repoRoot } from "./git.ts";

// Strict on purpose: nothing here may raise an agent's access level or add MCP servers.
const Command = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/, "use letters, digits, '.', '_', ':' or '-' (max 40)"),
  run: z.string().trim().min(1).max(4000),
  description: z.string().max(300).optional(),
  onWorktree: z.boolean().optional(),
});
const Schema = z.strictObject({
  commands: z.array(Command).max(50).default([]),
  worktree: z.strictObject({
    default: z.boolean().optional(),
    base: z.string().min(1).max(200).refine((b) => !b.startsWith("-"), 'must not start with "-"').optional(),
  }).optional(),
});
export type ProjectCommand = z.infer<typeof Command>;
export type ProjectConfig = z.infer<typeof Schema>;
export interface Project { config: ProjectConfig; path: string; hash: string }

/** Stable hash over what a command can execute; the caller stores approval per project path + hash. */
export function projectCommandsHash(commands: ProjectCommand[]): string {
  const canon = [...commands].sort((a, b) => a.name.localeCompare(b.name)).map((c) => [c.name, c.run, !!c.onWorktree]);
  return createHash("sha256").update(JSON.stringify(canon)).digest("hex");
}

function describe(path: string, err: z.ZodError): string {
  const parts = err.issues.map((i) => {
    const where = i.path.length ? i.path.join(".") : "top level";
    if (i.code === "unrecognized_keys") return `unknown key${i.keys.length > 1 ? "s" : ""} ${i.keys.map((k) => `"${k}"`).join(", ")} at ${where}`;
    return `${where}: ${i.message}`;
  });
  return `${path} is invalid: ${parts.join("; ")}. Allowed: commands[{name, run, description?, onWorktree?}], worktree{default?, base?}.`;
}

/** Read `roots.json` from the repo root (or cwd outside a repo). Undefined when absent; throws a clear Error when invalid. */
export async function loadProject(cwd: string): Promise<Project | undefined> {
  const dir = (await repoRoot(cwd)) ?? cwd;
  const path = join(dir, "roots.json");
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new Error(`${path} is not valid JSON: ${(e as Error).message}`); }
  const parsed = Schema.safeParse(raw);
  if (!parsed.success) throw new Error(describe(path, parsed.error));
  const names = parsed.data.commands.map((c) => c.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`${path} is invalid: command name "${dup}" is used twice`);
  return { config: parsed.data, path, hash: projectCommandsHash(parsed.data.commands) };
}

export function findCommand(config: ProjectConfig, name: string): ProjectCommand | undefined {
  return config.commands.find((c) => c.name === name);
}

/**
 * Run a project command through the user's shell in its own process group, output merged.
 * On abort: SIGTERM to the group, SIGKILL after 3 s. Returns the exit code (128+n when killed by signal n).
 */
export function runCommand(cwd: string, cmd: Pick<ProjectCommand, "run">, o: { signal?: AbortSignal; onOutput?: (chunk: string) => void; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  if (o.signal?.aborted) return Promise.resolve(130);
  const posix = process.platform !== "win32";
  const shell = process.env.SHELL || "sh";
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ["-c", cmd.run], { cwd, detached: posix, stdio: ["ignore", "pipe", "pipe"], env: o.env ?? process.env });
    const decoders = [new TextDecoder(), new TextDecoder()];
    [child.stdout, child.stderr].forEach((s, i) => s?.on("data", (b: Buffer) => o.onOutput?.(decoders[i]!.decode(b, { stream: true }))));
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (sig: NodeJS.Signals) => {
      try { if (posix && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch {}
    };
    const onAbort = () => { kill("SIGTERM"); killTimer = setTimeout(() => kill("SIGKILL"), 3000); };
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => { if (killTimer) clearTimeout(killTimer); o.signal?.removeEventListener("abort", onAbort); };
    child.on("error", (e) => { done(); reject(new Error(`cannot start ${shell}: ${e.message}`)); });
    child.on("close", (code, sig) => { done(); resolve(code ?? 128 + (sig ? (constants.signals[sig] ?? 0) : 0)); });
  });
}
