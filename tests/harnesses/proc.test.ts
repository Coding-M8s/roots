import { describe, expect, test } from "bun:test";
import { spawnTransport } from "../../src/harnesses/acp/client.ts";
import { liveChildCount } from "../../src/harnesses/proc.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("child process cleanup", () => {
  test.skipIf(process.platform === "win32")("kill() terminates the whole process group (grandchildren too), SIGKILL after grace", async () => {
    // sh spawns a grandchild that ignores SIGTERM, and prints its pid.
    const t = spawnTransport({ command: "/bin/sh", args: ["-c", "(trap '' TERM; sleep 60) & echo $!; wait"] });
    const reader = (t.stdout as any as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    const first = await reader.next();
    const gpid = Number(new TextDecoder().decode(first.value).trim());
    expect(gpid).toBeGreaterThan(1);
    expect(alive(gpid)).toBe(true);
    expect(liveChildCount()).toBeGreaterThan(0);
    t.kill();
    await t.exited;
    // grandchild ignores SIGTERM: must be gone after the 3s SIGKILL escalation
    const t0 = Date.now();
    while (alive(gpid) && Date.now() - t0 < 6000) await Bun.sleep(100);
    expect(alive(gpid)).toBe(false);
  }, 15000);
});
