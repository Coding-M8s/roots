import { and, asc, desc, eq, gt, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { AccessLevel, AgentEvent, AgentInstanceConfig } from "../core/types.ts";
import type { RootsDb } from "./db.ts";
import { SECRET_VALUE, redactSecrets } from "./redact.ts";
import * as s from "./schema.ts";

export { redactSecrets };

const now = () => Date.now();
const uid = () => crypto.randomUUID();

// ---------------------------------------------------------------------------
// Secret guard
// ---------------------------------------------------------------------------

const SECRET_KEY = /(api[_-]?key|token|secret|password)/i;

/** Throws if obj contains something that looks like a credential. Never echoes the value. */
export function assertNoSecrets(obj: unknown, path = "$"): void {
  if (typeof obj === "string") {
    if (SECRET_VALUE.test(obj)) throw new Error(`Refusing to store a secret-looking value at ${path}`);
  } else if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoSecrets(v, `${path}[${i}]`));
  } else if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEY.test(k) && typeof v === "string" && v.length > 0) {
        throw new Error(`Refusing to store a secret under key "${k}" at ${path}`);
      }
      assertNoSecrets(v, `${path}.${k}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export type SessionRow = typeof s.rootsSessions.$inferSelect;
export type MessageRow = typeof s.conversationMessages.$inferSelect;
export type NativeSessionRow = typeof s.nativeAgentSessions.$inferSelect;
export type HandoffRow = typeof s.contextHandoffs.$inferSelect;
export type EventRow = typeof s.executionEvents.$inferSelect;
export type ScheduleRow = typeof s.schedules.$inferSelect;

export type SessionKind = "main" | "side" | "task";
export interface NewSession {
  title?: string;
  instanceId?: string;
  modelId?: string;
  /** Project the session belongs to, when projectPath is a worktree. */
  homePath?: string;
  branch?: string;
  baseRef?: string;
  access?: AccessLevel;
  kind?: SessionKind;
  parentId?: string;
}
export interface SessionFilter {
  /** Matches the working directory or the project a worktree belongs to. */
  project?: string;
  /** Default false: archived sessions are left out. "only" lists just those. */
  archived?: boolean | "only";
  /** Default false: sessions that sleep now are left out. */
  sleeping?: boolean;
  /** Default false: side and task sessions are left out. */
  children?: boolean;
  parentId?: string;
}

const escapeLike = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

export class SessionRepo {
  constructor(private db: RootsDb) {}

  create(projectPath: string, title = "New session", instanceId?: string, modelId?: string, extra: NewSession = {}): SessionRow {
    const t = now();
    const row: SessionRow = {
      id: uid(), projectPath, title: redactSecrets(title), createdAt: t, updatedAt: t,
      activeInstanceId: instanceId ?? null, activeModelId: modelId ?? null, status: "active",
      homePath: extra.homePath ?? null, branch: extra.branch ?? null, baseRef: extra.baseRef ?? null,
      access: extra.access ?? "ask", kind: extra.kind ?? "main", parentId: extra.parentId ?? null,
      pinnedAt: null, sleepUntil: null, archivedAt: null, prUrl: null,
    };
    this.db.insert(s.rootsSessions).values(row).run();
    return row;
  }
  get(id: string): SessionRow | undefined {
    return this.db.select().from(s.rootsSessions).where(eq(s.rootsSessions.id, id)).get();
  }
  /** Exact id, or the only session whose id starts with `idOrPrefix` (4+ characters). */
  find(idOrPrefix: string): SessionRow | undefined {
    const exact = this.get(idOrPrefix);
    if (exact || idOrPrefix.length < 4) return exact;
    const rows = this.db.select().from(s.rootsSessions)
      .where(sql`${s.rootsSessions.id} LIKE ${`${escapeLike(idOrPrefix)}%`} ESCAPE '\\'`).limit(2).all();
    return rows.length === 1 ? rows[0] : undefined;
  }
  /** Pinned first, then most recently used. */
  list(filter: string | SessionFilter = {}): SessionRow[] {
    const f: SessionFilter = typeof filter === "string" ? { project: filter } : filter;
    const t = s.rootsSessions;
    return this.db.select().from(t).where(and(
      f.project ? or(eq(t.projectPath, f.project), eq(t.homePath, f.project)) : undefined,
      f.archived === "only" ? sql`${t.archivedAt} IS NOT NULL` : f.archived ? undefined : isNull(t.archivedAt),
      f.sleeping ? undefined : or(isNull(t.sleepUntil), lte(t.sleepUntil, now())),
      f.parentId ? eq(t.parentId, f.parentId) : f.children ? undefined : eq(t.kind, "main"),
    )).orderBy(sql`${t.pinnedAt} IS NULL`, desc(t.updatedAt)).all();
  }
  /** Change session fields without counting as activity. */
  patch(id: string, set: Partial<Omit<SessionRow, "id" | "createdAt">>) {
    if (Object.keys(set).length) this.db.update(s.rootsSessions).set(set).where(eq(s.rootsSessions.id, id)).run();
  }
  search(query: string): SessionRow[] {
    const pat = `%${escapeLike(query)}%`;
    return this.db.select().from(s.rootsSessions)
      .where(or(
        sql`${s.rootsSessions.title} LIKE ${pat} ESCAPE '\\'`,
        sql`EXISTS (SELECT 1 FROM conversation_messages m WHERE m.roots_session_id = ${s.rootsSessions.id} AND m.content LIKE ${pat} ESCAPE '\\')`,
      ))
      .orderBy(desc(s.rootsSessions.updatedAt)).all();
  }
  rename(id: string, title: string) {
    this.db.update(s.rootsSessions).set({ title: redactSecrets(title), updatedAt: now() }).where(eq(s.rootsSessions.id, id)).run();
  }
  delete(id: string) {
    this.db.delete(s.rootsSessions).where(eq(s.rootsSessions.id, id)).run();
  }
  setActive(id: string, instanceId: string, modelId?: string | null) {
    this.db.update(s.rootsSessions)
      .set({ activeInstanceId: instanceId, activeModelId: modelId ?? null, updatedAt: now() })
      .where(eq(s.rootsSessions.id, id)).run();
  }
  touch(id: string) {
    this.db.update(s.rootsSessions).set({ updatedAt: now() }).where(eq(s.rootsSessions.id, id)).run();
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface NewMessage {
  role: MessageRow["role"];
  content?: string;
  instanceId?: string;
  modelId?: string;
  turnId?: string;
  meta?: Record<string, unknown>;
  /** Assistant messages MUST start 'interrupted' and flip to 'complete' on turn.completed. */
  status?: MessageRow["status"];
}

export class MessageRepo {
  constructor(private db: RootsDb) {}

  append(rootsSessionId: string, m: NewMessage): MessageRow {
    return this.db.transaction((tx) => {
      const max = tx.select({ v: sql<number>`COALESCE(MAX(${s.conversationMessages.seq}), 0)` })
        .from(s.conversationMessages).where(eq(s.conversationMessages.rootsSessionId, rootsSessionId)).get();
      const row: MessageRow = {
        id: uid(), rootsSessionId, seq: (max?.v ?? 0) + 1, role: m.role,
        instanceId: m.instanceId ?? null, modelId: m.modelId ?? null, turnId: m.turnId ?? null,
        content: redactSecrets(m.content ?? ""), metaJson: m.meta ? redactSecrets(JSON.stringify(m.meta)) : null,
        status: m.status ?? "complete", createdAt: now(),
      };
      tx.insert(s.conversationMessages).values(row).run();
      return row;
    });
  }
  update(id: string, patch: { content?: string; status?: MessageRow["status"]; meta?: Record<string, unknown> }) {
    const set: Partial<MessageRow> = {};
    if (patch.content !== undefined) set.content = redactSecrets(patch.content);
    if (patch.status) set.status = patch.status;
    if (patch.meta) set.metaJson = redactSecrets(JSON.stringify(patch.meta));
    if (Object.keys(set).length) this.db.update(s.conversationMessages).set(set).where(eq(s.conversationMessages.id, id)).run();
  }
  listBySession(rootsSessionId: string, afterSeq = 0): MessageRow[] {
    return this.db.select().from(s.conversationMessages)
      .where(and(eq(s.conversationMessages.rootsSessionId, rootsSessionId), gt(s.conversationMessages.seq, afterSeq)))
      .orderBy(asc(s.conversationMessages.seq)).all();
  }
  /** Copy a transcript up to (and including) `uptoSeq` into another, empty session. */
  copy(fromSessionId: string, toSessionId: string, uptoSeq = Number.MAX_SAFE_INTEGER): number {
    const rows = this.listBySession(fromSessionId).filter((m) => m.seq <= uptoSeq);
    this.db.transaction((tx) => {
      for (const m of rows) tx.insert(s.conversationMessages).values({ ...m, id: uid(), rootsSessionId: toSessionId }).run();
    });
    return rows.length;
  }
  /** Remove this message and everything after it. */
  deleteFrom(rootsSessionId: string, seq: number) {
    this.db.delete(s.conversationMessages)
      .where(and(eq(s.conversationMessages.rootsSessionId, rootsSessionId), gte(s.conversationMessages.seq, seq))).run();
  }
  latestSeq(rootsSessionId: string): number {
    return this.db.select({ v: sql<number>`COALESCE(MAX(${s.conversationMessages.seq}), 0)` })
      .from(s.conversationMessages).where(eq(s.conversationMessages.rootsSessionId, rootsSessionId)).get()?.v ?? 0;
  }
}

// ---------------------------------------------------------------------------
// Native sessions
// ---------------------------------------------------------------------------

export class NativeSessionRepo {
  constructor(private db: RootsDb) {}

  get(rootsSessionId: string, instanceId: string): NativeSessionRow | undefined {
    return this.db.select().from(s.nativeAgentSessions)
      .where(and(eq(s.nativeAgentSessions.rootsSessionId, rootsSessionId), eq(s.nativeAgentSessions.instanceId, instanceId)))
      .get();
  }
  upsert(rootsSessionId: string, instanceId: string, nativeSessionId: string, modelId?: string): NativeSessionRow {
    const t = now();
    const existing = this.get(rootsSessionId, instanceId);
    if (existing) {
      this.db.update(s.nativeAgentSessions)
        // A different native id means a fresh native session that has seen nothing.
        .set({ nativeSessionId, modelId: modelId ?? existing.modelId, lastUsedAt: t, ...(existing.nativeSessionId !== nativeSessionId ? { handoffSeq: 0 } : {}) })
        .where(eq(s.nativeAgentSessions.id, existing.id)).run();
    } else {
      this.db.insert(s.nativeAgentSessions).values({
        id: uid(), rootsSessionId, instanceId, nativeSessionId, modelId: modelId ?? null,
        createdAt: t, lastUsedAt: t, handoffSeq: 0,
      }).run();
    }
    return this.get(rootsSessionId, instanceId)!;
  }
  delete(rootsSessionId: string, instanceId: string) {
    this.db.delete(s.nativeAgentSessions)
      .where(and(eq(s.nativeAgentSessions.rootsSessionId, rootsSessionId), eq(s.nativeAgentSessions.instanceId, instanceId)))
      .run();
  }
  deleteAll(rootsSessionId: string) {
    this.db.delete(s.nativeAgentSessions).where(eq(s.nativeAgentSessions.rootsSessionId, rootsSessionId)).run();
  }
  setHandoffSeq(rootsSessionId: string, instanceId: string, seq: number) {
    this.db.update(s.nativeAgentSessions)
      .set({ handoffSeq: seq, lastUsedAt: now() })
      .where(and(eq(s.nativeAgentSessions.rootsSessionId, rootsSessionId), eq(s.nativeAgentSessions.instanceId, instanceId)))
      .run();
  }
}

// ---------------------------------------------------------------------------
// Events (summarized only)
// ---------------------------------------------------------------------------

const PERSISTED = /^(tool\.|permission\.|turn\.|execution\.|model\.changed$|usage\.updated$|context\.compacted$)/;
export const shouldPersistEvent = (type: string) => PERSISTED.test(type);

export class EventRepo {
  constructor(private db: RootsDb) {}

  /** Persist if summarized-type. Truncates large payload strings. */
  append(e: AgentEvent): boolean {
    if (!shouldPersistEvent(e.type) || e.seq === undefined) return false;
    const { rootsSessionId, instanceId, turnId, ts, seq, type, nativeSessionId: _n, meta: _m, ...rest } = e as Record<string, any>;
    const payload = redactSecrets(JSON.stringify(rest, (_k, v) => (typeof v === "string" && v.length > 2000 ? v.slice(0, 2000) + "…" : v)));
    this.db.insert(s.executionEvents).values({
      rootsSessionId, seq: seq as number, turnId: turnId ?? null, instanceId, type, payloadJson: payload, ts,
    }).run();
    return true;
  }
  list(rootsSessionId: string): EventRow[] {
    return this.db.select().from(s.executionEvents)
      .where(eq(s.executionEvents.rootsSessionId, rootsSessionId)).orderBy(asc(s.executionEvents.seq)).all();
  }
  /** Usage rows since a time (ms), newest last, with the project they belong to. */
  usageSince(since: number, sessionId?: string) {
    return this.db.select({
      sessionId: s.executionEvents.rootsSessionId, instanceId: s.executionEvents.instanceId, turnId: s.executionEvents.turnId,
      payloadJson: s.executionEvents.payloadJson, ts: s.executionEvents.ts, projectPath: s.rootsSessions.projectPath, homePath: s.rootsSessions.homePath,
    }).from(s.executionEvents).innerJoin(s.rootsSessions, eq(s.rootsSessions.id, s.executionEvents.rootsSessionId))
      .where(and(eq(s.executionEvents.type, "usage.updated"), gte(s.executionEvents.ts, since), sessionId ? eq(s.executionEvents.rootsSessionId, sessionId) : undefined))
      .orderBy(asc(s.executionEvents.ts)).all();
  }
  maxSeq(rootsSessionId: string): number {
    return this.db.select({ v: sql<number>`COALESCE(MAX(${s.executionEvents.seq}), 0)` })
      .from(s.executionEvents).where(eq(s.executionEvents.rootsSessionId, rootsSessionId)).get()?.v ?? 0;
  }
}

// ---------------------------------------------------------------------------
// Handoffs
// ---------------------------------------------------------------------------

export class HandoffRepo {
  constructor(private db: RootsDb) {}

  record(h: Omit<HandoffRow, "id" | "createdAt" | "error"> & { error?: string | null }): string {
    const id = uid();
    this.db.insert(s.contextHandoffs).values({ ...h, content: redactSecrets(h.content), error: h.error ? redactSecrets(h.error) : null, id, createdAt: now() }).run();
    return id;
  }
  markFailed(id: string, error: string) {
    this.db.update(s.contextHandoffs).set({ status: "failed", error }).where(eq(s.contextHandoffs.id, id)).run();
  }
  list(rootsSessionId: string): HandoffRow[] {
    return this.db.select().from(s.contextHandoffs)
      .where(eq(s.contextHandoffs.rootsSessionId, rootsSessionId)).orderBy(asc(s.contextHandoffs.createdAt)).all();
  }
}

// ---------------------------------------------------------------------------
// Prefs & instances
// ---------------------------------------------------------------------------

export class PrefsRepo {
  constructor(private db: RootsDb) {}

  get<T>(key: string): T | undefined {
    const r = this.db.select().from(s.userPreferences).where(eq(s.userPreferences.key, key)).get();
    return r ? (JSON.parse(r.valueJson) as T) : undefined;
  }
  set(key: string, value: unknown) {
    assertNoSecrets(value, key);
    const valueJson = JSON.stringify(value);
    this.db.insert(s.userPreferences).values({ key, valueJson })
      .onConflictDoUpdate({ target: s.userPreferences.key, set: { valueJson } }).run();
  }
}

export class ScheduleRepo {
  constructor(private db: RootsDb) {}

  create(r: Pick<ScheduleRow, "name" | "projectPath" | "prompt" | "rule"> & Partial<ScheduleRow>): ScheduleRow {
    const row: ScheduleRow = {
      instanceId: null, modelId: null, access: "ask", useWorktree: 0, enabled: 1, nextRunAt: null, lastRunAt: null,
      lastSessionId: null, lastResult: null, ...r, name: redactSecrets(r.name), prompt: redactSecrets(r.prompt), id: uid(), createdAt: now(),
    };
    this.db.insert(s.schedules).values(row).run();
    return row;
  }
  list(): ScheduleRow[] { return this.db.select().from(s.schedules).orderBy(asc(s.schedules.createdAt)).all(); }
  find(idOrName: string): ScheduleRow | undefined {
    const hits = this.list().filter((r) => r.id === idOrName || r.name === idOrName || (idOrName.length >= 4 && r.id.startsWith(idOrName)));
    return hits.length === 1 ? hits[0] : undefined;
  }
  patch(id: string, set: Partial<Omit<ScheduleRow, "id" | "createdAt">>) {
    this.db.update(s.schedules).set(set).where(eq(s.schedules.id, id)).run();
  }
  /**
   * Take a due schedule. Moves nextRunAt in one statement, so two Roots processes never run the same one.
   * Returns false when another process took it first.
   */
  claim(row: ScheduleRow, nextRunAt: number | null, at = now()): boolean {
    if (row.nextRunAt === null) return false;
    const r = this.db.update(s.schedules).set({ nextRunAt, lastRunAt: at, ...(nextRunAt === null ? { enabled: 0 } : {}) })
      .where(and(eq(s.schedules.id, row.id), eq(s.schedules.enabled, 1), eq(s.schedules.nextRunAt, row.nextRunAt))).returning({ id: s.schedules.id }).all();
    return r.length === 1;
  }
  due(at = now()): ScheduleRow[] {
    return this.db.select().from(s.schedules).where(and(eq(s.schedules.enabled, 1), lte(s.schedules.nextRunAt, at))).all();
  }
  delete(id: string) { this.db.delete(s.schedules).where(eq(s.schedules.id, id)).run(); }
}

export class InstanceRepo {
  constructor(private db: RootsDb) {}

  list(): AgentInstanceConfig[] {
    return this.db.select().from(s.agentInstances).all().map((r) => ({
      ...(JSON.parse(r.configJson) as Partial<AgentInstanceConfig>),
      id: r.id, driverId: r.driverId as AgentInstanceConfig["driverId"], displayName: r.displayName,
    }));
  }
  upsert(cfg: AgentInstanceConfig) {
    const { id, driverId, displayName, ...rest } = cfg;
    assertNoSecrets(cfg, `instance:${id}`);
    const configJson = JSON.stringify(rest);
    this.db.insert(s.agentInstances).values({ id, driverId, displayName, configJson, createdAt: now() })
      .onConflictDoUpdate({ target: s.agentInstances.id, set: { driverId, displayName, configJson } }).run();
  }
  delete(id: string) {
    this.db.delete(s.agentInstances).where(eq(s.agentInstances.id, id)).run();
  }
}

export function makeRepos(db: RootsDb) {
  return {
    sessions: new SessionRepo(db), messages: new MessageRepo(db), native: new NativeSessionRepo(db),
    events: new EventRepo(db), handoffs: new HandoffRepo(db), prefs: new PrefsRepo(db), schedules: new ScheduleRepo(db), instances: new InstanceRepo(db),
  };
}
export type Repos = ReturnType<typeof makeRepos>;
