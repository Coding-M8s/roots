/**
 * Transcript store. Items are append-only so Ink's <Static> prints each exactly once.
 * Keyed by Roots session id: switching/resuming a session bumps `epoch` (Static remounts)
 * and re-prints the banner plus that session's history.
 */
import type { ControllerState } from "../core/controller.ts";
import type { MessageRow } from "../storage/repositories.ts";
import { agentBilling, agentName, findAgent } from "./format.ts";
import type { ExecutionMode } from "../core/types.ts";
import { showTool, type ToolDisplay } from "./toolDisplay.ts";

export interface BannerInfo {
  cwd: string;
  agent: string;
  model: string;
  billing: ExecutionMode;
  auth: string;
  resumed: boolean;
  /** Approved startup image already printed above; skip ASCII art. */
  imagePrinted: boolean;
  compact: boolean;
}

export type Tone = "info" | "error" | "dim";

export type Item =
  | { id: string; kind: "banner"; info: BannerInfo }
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string; status: MessageRow["status"]; agentLabel?: string }
  | { id: string; kind: "tool"; text: string }
  | { id: string; kind: "handoff"; text: string }
  | { id: string; kind: "notice"; text: string; tone: Tone };

type NewItem = Item extends infer I ? (I extends { id: string } ? Omit<I, "id"> & { id?: string } : never) : never;

const RANK: Record<string, number> = { user: 0, handoff: 1, system: 1, tool: 2, assistant: 3 };

export class TranscriptStore {
  items: Item[] = [];
  epoch = 0;
  sessionId?: string;
  private seen = new Set<string>();
  private lastAssistant?: string;
  private n = 0;

  constructor(private opts: { imagePrinted?: boolean } = {}) {}

  private push(i: NewItem) {
    this.items = [...this.items, { ...i, id: i.id ?? `n${++this.n}` } as Item];
  }

  banner(state: ControllerState, cwd: string, compact = false) {
    const sess = state.session!;
    const agent = findAgent(state, sess.activeInstanceId);
    const auth = agent?.blockedReason ? `blocked: ${agent.blockedReason}` : agent?.auth
      ? `${agent.auth.ready ? "ready" : "not ready"} · ${agent.auth.detail}` : agent?.error ? `error: ${agent.error}` : ""; // not checked yet: the line is left out
    this.push({
      kind: "banner",
      info: {
        cwd, agent: agentName(state, sess.activeInstanceId), model: sess.activeModelId ?? "default",
        billing: agentBilling(agent), auth, resumed: state.messages.length > 0,
        imagePrinted: !!this.opts.imagePrinted, compact,
      },
    });
  }

  notice(text: string, tone: Tone = "info") { this.push({ kind: "notice", text, tone }); }

  /** /clear: start visually fresh, keep the session. */
  clear(state: ControllerState, cwd: string) {
    this.epoch++;
    this.items = [];
    this.seen.clear();
    this.lastAssistant = undefined;
    for (const m of state.messages) this.seen.add(m.id); // history is not re-printed
    this.banner(state, cwd, true);
  }

  /** Commit newly finalized rows. Safe to call on every render. */
  sync(state: ControllerState, cwd: string, tools: ToolDisplay = "all") {
    const sess = state.session;
    if (!sess) return;
    if (sess.id !== this.sessionId) {
      this.sessionId = sess.id;
      this.epoch++;
      this.items = [];
      this.seen.clear();
      this.lastAssistant = undefined;
      this.banner(state, cwd);
    }
    const live = state.activeTurn?.turnId;
    const fresh = state.messages.filter((m) => !this.seen.has(m.id) && !(m.role === "assistant" && m.turnId && m.turnId === live));
    if (!fresh.length) return;
    // Within a turn show: user, handoff, tools, then the assistant answer.
    const ordered: MessageRow[] = [];
    for (let i = 0; i < fresh.length; ) {
      let j = i;
      while (j < fresh.length && fresh[j]!.turnId === fresh[i]!.turnId && fresh[i]!.turnId) j++;
      if (j === i) j = i + 1;
      ordered.push(...fresh.slice(i, j).sort((a, b) => (RANK[a.role] ?? 1) - (RANK[b.role] ?? 1) || a.seq - b.seq));
      i = j;
    }
    for (const m of ordered) {
      this.seen.add(m.id);
      if (m.role === "user") this.push({ id: m.id, kind: "user", text: m.content });
      else if (m.role === "tool") {
        if (showTool(tools, m.content.endsWith(" (failed)"))) this.push({ id: m.id, kind: "tool", text: m.content });
      }
      else if (m.role === "handoff") this.push({ id: m.id, kind: "handoff", text: `↪ context handed off to ${m.instanceId ? agentName(state, m.instanceId) : m.content}` });
      else if (m.role === "system") this.push({ id: m.id, kind: "notice", text: m.content, tone: "dim" });
      else {
        if (!m.content.trim() && m.status === "complete") continue;
        const changed = !!m.instanceId && !!this.lastAssistant && m.instanceId !== this.lastAssistant;
        if (m.instanceId) this.lastAssistant = m.instanceId;
        const label = changed ? `${agentName(state, m.instanceId)}${m.modelId ? ` · ${m.modelId}` : ""}` : undefined;
        this.push({ id: m.id, kind: "assistant", text: m.content, status: m.status, agentLabel: label });
      }
    }
  }
}
