import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "./migrate.ts";
import * as schema from "./schema.ts";

export function resolveDataDir(): string {
  if (process.env.ROOTS_DATA_DIR) return process.env.ROOTS_DATA_DIR;
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "roots");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "roots");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "roots");
}

/** Create a directory (and parents) owner-only (0700). Best effort on Windows. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    // Only tighten directories we own (never e.g. a shared /tmp).
    const st = statSync(dir);
    if (typeof process.getuid !== "function" || st.uid === process.getuid()) chmodSync(dir, 0o700);
  } catch {}
}

export type RootsDb = ReturnType<typeof openDb>;

/** Opens (and migrates) the DB. Pass ":memory:" for tests. */
export function openDb(path: string = join(resolveDataDir(), "roots.db")) {
  if (path !== ":memory:") ensurePrivateDir(dirname(path));
  const sqlite = new Database(path, { create: true });
  if (path !== ":memory:") {
    // Session history may contain sensitive project text: owner-only.
    for (const f of [path, `${path}-wal`, `${path}-shm`]) {
      try { if (existsSync(f)) chmodSync(f, 0o600); } catch {}
    }
  }
  migrate(sqlite);
  if (path !== ":memory:") {
    for (const f of [`${path}-wal`, `${path}-shm`]) {
      try { if (existsSync(f)) chmodSync(f, 0o600); } catch {}
    }
  }
  return Object.assign(drizzle(sqlite, { schema }), { sqlite });
}
