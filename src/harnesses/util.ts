/** Small helpers shared by all harness adapters. */
import type { AgentAvailability } from "../core/types.ts";

/** First candidate found on PATH (or an explicit path that exists). */
export function findExecutable(names: string[]): string | undefined {
  for (const n of names) {
    const p = n.includes("/") ? (Bun.file(n).size > 0 ? n : null) : Bun.which(n);
    if (p) return p;
  }
  return undefined;
}

/** Minimal unbounded async queue. */
export class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<(v: T) => void> = [];
  push(v: T): void {
    const w = this.waiters.shift();
    if (w) w(v);
    else this.items.push(v);
  }
  next(): Promise<T> {
    if (this.items.length) return Promise.resolve(this.items.shift()!);
    return new Promise((r) => this.waiters.push(r));
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run a short command with a timeout. Env values of undefined are removed. */
export async function runCommand(
  cmd: string[],
  opts: { env?: Record<string, string | undefined>; timeoutMs?: number; cwd?: string } = {},
): Promise<RunResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const proc = Bun.spawn(cmd, { env, cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, opts.timeoutMs ?? 15000);
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    return { code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function detectExecutable(
  names: string[],
  versionArgs: string[] = ["--version"],
  env?: Record<string, string | undefined>,
): Promise<AgentAvailability> {
  const exe = findExecutable(names);
  if (!exe) return { installed: false, error: `none of [${names.join(", ")}] found on PATH` };
  try {
    const r = await runCommand([exe, ...versionArgs], { timeoutMs: 10000, env });
    const version = (r.stdout.trim() || r.stderr.trim()).split("\n")[0]?.slice(0, 200);
    return { installed: true, executablePath: exe, version: version || undefined };
  } catch (e) {
    return { installed: true, executablePath: exe, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Strip ANSI escapes from CLI output. */
export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}
