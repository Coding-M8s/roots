/**
 * Child-process lifecycle helpers: process-group spawn (POSIX), graceful
 * SIGTERM -> SIGKILL escalation, and a synchronous kill-on-exit hook so a crashing
 * or exiting Roots never leaves agent processes (or their grandchildren) behind.
 */

export interface KillableProc {
  pid: number;
  kill(signal?: number | NodeJS.Signals): void;
}

const live = new Set<KillableProc>();
let hooked = false;
const useGroups = process.platform !== "win32";

function signalTree(p: KillableProc, sig: NodeJS.Signals): void {
  try {
    // Negative pid = the whole process group (we spawn with detached: true on POSIX).
    if (useGroups && p.pid > 0) process.kill(-p.pid, sig);
    else p.kill(sig);
  } catch {
    try {
      p.kill(sig);
    } catch {}
  }
}

function killAllSync(): void {
  for (const p of live) signalTree(p, "SIGKILL");
  live.clear();
}

function ensureHook(): void {
  if (hooked) return;
  hooked = true;
  process.on("exit", killAllSync);
  // Default handlers for these signals do not run 'exit' listeners. SIGINT is left to the UI (it exits normally, running 'exit').
  for (const sig of ["SIGTERM", "SIGHUP"] as const) {
    const h = () => {
      killAllSync();
      // Restore default behaviour (and any other listeners) by re-raising.
      process.removeListener(sig, h);
      process.kill(process.pid, sig);
    };
    process.on(sig, h);
  }
}

/** Register a spawned child for cleanup. Returns an untrack function (call on exit). */
export function trackChild(p: KillableProc): () => void {
  ensureHook();
  live.add(p);
  return () => void live.delete(p);
}

export function liveChildCount(): number {
  return live.size;
}

/** SIGTERM the process group now, SIGKILL after `graceMs` if it has not exited. */
export function terminateTree(p: KillableProc, exited: Promise<unknown>, graceMs = 3000): void {
  signalTree(p, "SIGTERM");
  // The leader may exit on SIGTERM while a grandchild ignores it, so the escalation is NOT cancelled on
  // exit: it re-checks that the group still exists (signal 0) and then SIGKILLs it.
  const t = setTimeout(() => {
    if (useGroups && p.pid > 0) {
      try {
        process.kill(-p.pid, 0);
      } catch {
        return; // group already gone
      }
    }
    signalTree(p, "SIGKILL");
  }, graceMs);
  (t as any).unref?.();
  void exited; // (kept in the signature for callers that want to await the leader)
}

export const SPAWN_GROUP_OPTS: { detached?: boolean } = useGroups ? { detached: true } : {};
