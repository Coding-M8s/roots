import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const agentInstances = sqliteTable("agent_instances", {
  id: text("id").primaryKey(),
  driverId: text("driver_id").notNull(),
  displayName: text("display_name").notNull(),
  /** NON-secret config only. */
  configJson: text("config_json").notNull().default("{}"),
  createdAt: integer("created_at").notNull(),
});

export const rootsSessions = sqliteTable("roots_sessions", {
  id: text("id").primaryKey(),
  projectPath: text("project_path").notNull(),
  title: text("title").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  activeInstanceId: text("active_instance_id"),
  activeModelId: text("active_model_id"),
  status: text("status").notNull().default("active"),
});

export const nativeAgentSessions = sqliteTable(
  "native_agent_sessions",
  {
    id: text("id").primaryKey(),
    rootsSessionId: text("roots_session_id").notNull().references(() => rootsSessions.id, { onDelete: "cascade" }),
    instanceId: text("instance_id").notNull(),
    nativeSessionId: text("native_session_id").notNull(),
    modelId: text("model_id"),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at").notNull(),
    /** Transcript seq up to which this native session has already seen context. */
    handoffSeq: integer("handoff_seq").notNull().default(0),
  },
  (t) => [uniqueIndex("native_sessions_uq").on(t.rootsSessionId, t.instanceId)],
);

export const conversationMessages = sqliteTable(
  "conversation_messages",
  {
    id: text("id").primaryKey(),
    rootsSessionId: text("roots_session_id").notNull().references(() => rootsSessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role", { enum: ["user", "assistant", "tool", "system", "handoff"] }).notNull(),
    instanceId: text("instance_id"),
    modelId: text("model_id"),
    turnId: text("turn_id"),
    content: text("content").notNull().default(""),
    metaJson: text("meta_json"),
    status: text("status", { enum: ["complete", "interrupted", "error"] }).notNull().default("complete"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("messages_seq_uq").on(t.rootsSessionId, t.seq)],
);

/** Summarized events only (no message.delta). */
export const executionEvents = sqliteTable(
  "execution_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    rootsSessionId: text("roots_session_id").notNull().references(() => rootsSessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    turnId: text("turn_id"),
    instanceId: text("instance_id"),
    type: text("type").notNull(),
    payloadJson: text("payload_json").notNull(),
    ts: integer("ts").notNull(),
  },
  (t) => [index("events_session_seq").on(t.rootsSessionId, t.seq)],
);

export const contextHandoffs = sqliteTable("context_handoffs", {
  id: text("id").primaryKey(),
  rootsSessionId: text("roots_session_id").notNull().references(() => rootsSessions.id, { onDelete: "cascade" }),
  fromInstanceId: text("from_instance_id"),
  toInstanceId: text("to_instance_id").notNull(),
  nativeSessionId: text("native_session_id"),
  uptoSeq: integer("upto_seq").notNull(),
  content: text("content").notNull(),
  createdAt: integer("created_at").notNull(),
  status: text("status", { enum: ["delivered", "failed"] }).notNull(),
  error: text("error"),
});

export const userPreferences = sqliteTable("user_preferences", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
});
