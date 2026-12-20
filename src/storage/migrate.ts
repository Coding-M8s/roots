import type { Database } from "bun:sqlite";
import m0 from "./migrations/0000_boring_scrambler.sql" with { type: "text" };
import m1 from "./migrations/0001_session_tools.sql" with { type: "text" };

/** Embedded so it works inside `bun build --compile`. Append new migrations; never edit old ones. */
export const MIGRATIONS: { name: string; sql: string }[] = [
  { name: "0000_boring_scrambler", sql: m0 },
  { name: "0001_session_tools", sql: m1 },
];

export function migrate(sqlite: Database): void {
  sqlite.run("PRAGMA journal_mode=WAL");
  sqlite.run("PRAGMA foreign_keys=ON");
  sqlite.run("CREATE TABLE IF NOT EXISTS __roots_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const applied = new Set(
    sqlite.query<{ name: string }, []>("SELECT name FROM __roots_migrations").all().map((r) => r.name),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    const statements = m.sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
    sqlite.transaction(() => {
      for (const s of statements) sqlite.run(s);
      sqlite.run("INSERT INTO __roots_migrations (name, applied_at) VALUES (?, ?)", [m.name, Date.now()]);
    })();
  }
}
