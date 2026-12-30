import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { migrate } from "../src/storage/migrate.ts";
import { assertNoSecrets, redactSecrets } from "../src/storage/repositories.ts";
import { makeApp, tempDbPath } from "./helpers.ts";

describe("migrations", () => {
  test("apply on fresh db and are idempotent", () => {
    const sqlite = new Database(":memory:");
    migrate(sqlite);
    migrate(sqlite);
    const tables = sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of ["agent_instances", "roots_sessions", "native_agent_sessions", "conversation_messages", "execution_events", "context_handoffs", "user_preferences", "schedules", "__roots_migrations"]) {
      expect(tables).toContain(t);
    }
    expect(sqlite.query("SELECT COUNT(*) AS c FROM __roots_migrations").get()).toEqual({ c: 2 });
    expect(sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });
  test("file db uses WAL", () => {
    const { db } = makeApp({ dbPath: tempDbPath() });
    expect(db.sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  });
});

describe("repositories", () => {
  test("session CRUD, search, rename, delete cascades", () => {
    const { repos } = makeApp();
    const a = repos.sessions.create("/p1", "Alpha");
    const b = repos.sessions.create("/p2", "Beta");
    repos.messages.append(b.id, { role: "user", content: "fix the flux capacitor 100%" });
    expect(repos.sessions.get(a.id)?.title).toBe("Alpha");
    expect(repos.sessions.list("/p1").map((s) => s.id)).toEqual([a.id]);
    expect(repos.sessions.list().length).toBe(2);
    expect(repos.sessions.search("alph").map((s) => s.id)).toEqual([a.id]);
    expect(repos.sessions.search("capacitor").map((s) => s.id)).toEqual([b.id]);
    expect(repos.sessions.search("100%").map((s) => s.id)).toEqual([b.id]);
    expect(repos.sessions.search("zzz")).toEqual([]);
    repos.sessions.rename(a.id, "Gamma");
    expect(repos.sessions.get(a.id)?.title).toBe("Gamma");
    repos.sessions.setActive(a.id, "claude", "m1");
    expect(repos.sessions.get(a.id)).toMatchObject({ activeInstanceId: "claude", activeModelId: "m1" });
    repos.sessions.delete(b.id);
    expect(repos.sessions.get(b.id)).toBeUndefined();
    expect(repos.messages.listBySession(b.id)).toEqual([]);
  });

  test("message seq is ordered and gap-free", () => {
    const { repos } = makeApp();
    const s = repos.sessions.create("/p");
    const o = repos.sessions.create("/q");
    for (let i = 0; i < 5; i++) repos.messages.append(s.id, { role: "user", content: `m${i}` });
    repos.messages.append(o.id, { role: "user", content: "other" });
    expect(repos.messages.listBySession(s.id).map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(repos.messages.listBySession(o.id).map((m) => m.seq)).toEqual([1]);
    expect(repos.messages.listBySession(s.id, 3).map((m) => m.seq)).toEqual([4, 5]);
  });

  test("prefs and instances roundtrip", () => {
    const { repos } = makeApp();
    repos.prefs.set("k", { a: 1 });
    expect(repos.prefs.get("k")).toEqual({ a: 1 });
    repos.instances.upsert({ id: "x", driverId: "acp", displayName: "X", executable: "/bin/x", args: ["--acp"] });
    expect(repos.instances.list().find((i) => i.id === "x")).toMatchObject({ executable: "/bin/x", args: ["--acp"] });
  });
});

describe("assertNoSecrets", () => {
  test("rejects secret-looking keys and values", () => {
    expect(() => assertNoSecrets({ apiKey: "abc" })).toThrow();
    expect(() => assertNoSecrets({ nested: { api_key: "abc" } })).toThrow();
    expect(() => assertNoSecrets({ token: "abc" })).toThrow();
    expect(() => assertNoSecrets({ v: "sk-ant-api03-abcdefghijkl" })).toThrow();
    expect(() => assertNoSecrets({ v: "sk-abcdefghijklmnopqrstuvwx" })).toThrow();
    expect(() => assertNoSecrets({ list: ["xai-abcdefghijklmnopqrst"] })).toThrow();
  });
  test("allows benign data", () => {
    expect(() => assertNoSecrets({ apiKey: "", baseUrl: "https://x", maxTokens: 5, env: { FOO: "bar" } })).not.toThrow();
  });
  test("repo writes are guarded", () => {
    const { repos } = makeApp();
    expect(() => repos.prefs.set("k", { apiKey: "zzz" })).toThrow();
    expect(() => repos.instances.upsert({ id: "y", driverId: "acp", displayName: "Y", env: { OPENAI_API_KEY: "abc" } })).toThrow();
  });
});

describe("secret redaction and file permissions", () => {
  const KEY = "sk-ant-api03-abcdefghijklmnop1234";
  test("titles and schedule names are stored without keys", () => {
    const { repos } = makeApp();
    const key = `sk-ant-${"a".repeat(24)}`;
    const row = repos.sessions.create("/p", `use ${key}`);
    expect(row.title).toBe("use [REDACTED]");
    repos.sessions.rename(row.id, `again ${key}`);
    expect(repos.sessions.get(row.id)!.title).toBe("again [REDACTED]");
    expect(repos.schedules.create({ name: key, projectPath: "/p", prompt: "x", rule: "every 2h" }).name).toBe("[REDACTED]");
  });
  test("redactSecrets handles keys, bearer tokens, private keys, assignments; idempotent", () => {
    const t = `key ${KEY} gh ghp_abcdefghijklmnopqrstuvwx Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstu -----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY----- ok`;
    const r = redactSecrets(t);
    for (const bad of [KEY, "ghp_abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvwxyz0123", "sk-proj-abcdefghijklmnopqrstu", "AAAA"]) expect(r).not.toContain(bad);
    expect(r).toContain("ok");
    expect(redactSecrets(r)).toBe(r);
    expect(redactSecrets("plain text, tokens: 12 inputTokens=300")).toBe("plain text, tokens: 12 inputTokens=300");
  });

  test("messages, events and handoffs are redacted before persisting", () => {
    const { repos } = makeApp();
    const sess = repos.sessions.create("/p");
    const m = repos.messages.append(sess.id, { role: "assistant", content: `here is ${KEY}`, meta: { note: KEY } });
    repos.messages.update(m.id, { content: `again ${KEY}` });
    const rows = repos.messages.listBySession(sess.id);
    expect(JSON.stringify(rows)).not.toContain(KEY);
    repos.events.append({ type: "tool.completed", toolCallId: "t", status: "completed", output: `out ${KEY}`, rootsSessionId: sess.id, instanceId: "mock-a", ts: 1, seq: 1 } as any);
    expect(JSON.stringify(repos.events.list(sess.id))).not.toContain(KEY);
    repos.handoffs.record({ rootsSessionId: sess.id, fromInstanceId: null, toInstanceId: "mock-b", nativeSessionId: null, uptoSeq: 1, content: `handoff ${KEY}`, status: "delivered" });
    expect(JSON.stringify(repos.handoffs.list(sess.id))).not.toContain(KEY);
  });

  test("data dir is 0700 and db file 0600", () => {
    const base = tempDbPath();
    const dir = join(dirname(base), "nested", "data");
    const path = join(dir, "roots.db");
    makeApp({ dbPath: path });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
