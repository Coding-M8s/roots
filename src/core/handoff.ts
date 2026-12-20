import { redactSecrets } from "../storage/redact.ts";
import type { MessageRow, NativeSessionRow } from "../storage/repositories.ts";
import type { AgentInstanceConfig } from "./types.ts";

export interface HandoffInput {
  messages: MessageRow[];
  fromInstance?: AgentInstanceConfig;
  toInstance: AgentInstanceConfig;
  nativeSession?: Pick<NativeSessionRow, "handoffSeq">;
  cwd: string;
  gitSummary?: string;
}
export interface HandoffResult { content: string; uptoSeq: number }

const RECENT = 20;
const MAX_MSG = 1200;
const MAX_TOOL = 160;

const HEADER = [
  "[Roots handoff]",
  "This is a Roots handoff: shared transcript only. No hidden reasoning or private agent state is transferred.",
  "Project files on disk are the source of truth; re-read them rather than trusting this summary.",
].join("\n");

const trunc = (t: string, n: number) => (t.length > n ? t.slice(0, n) + "…" : t);
/** Some agents run a known slash command found anywhere in a prompt: break quoted ones with a word joiner. */
const escapeSlash = (t: string) => t.replace(/(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu, "/\u2060");
const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();

function render(m: MessageRow): string {
  const who = m.role === "user" ? "User" : m.role === "assistant" ? `Assistant${m.instanceId ? ` (${m.instanceId})` : ""}` : m.role === "tool" ? "Tool" : m.role;
  const flag = m.status === "complete" ? "" : ` [${m.status}]`;
  const body = m.role === "tool" ? trunc(oneLine(m.content), MAX_TOOL) : trunc(m.content.trim(), MAX_MSG);
  return `- ${who}${flag}: ${escapeSlash(body)}`;
}

function filesTouched(msgs: MessageRow[]): string[] {
  const files = new Set<string>();
  for (const m of msgs) {
    if (m.role !== "tool" || !m.metaJson) continue;
    try {
      const f = (JSON.parse(m.metaJson) as { files?: unknown }).files;
      if (Array.isArray(f)) f.forEach((x) => typeof x === "string" && files.add(x));
    } catch { /* ignore bad meta */ }
  }
  return [...files];
}

export class HandoffService {
  /** Pure + deterministic: never calls a model. Null means nothing to inject. */
  build(i: HandoffInput): HandoffResult | null {
    const msgs = i.messages.filter((m) => m.role !== "handoff" && m.role !== "system");
    if (!msgs.length) return null;
    const latest = i.messages.reduce((a, m) => Math.max(a, m.seq), 0);
    const seen = i.nativeSession?.handoffSeq;
    if (seen !== undefined && seen >= latest) return null;

    const route = `Handing off${i.fromInstance ? ` from ${i.fromInstance.displayName}` : ""} to ${i.toInstance.displayName}. Working directory: ${i.cwd}`;
    const parts = [HEADER, route];

    if (seen !== undefined) {
      const delta = msgs.filter((m) => m.seq > seen);
      if (!delta.length) return null;
      parts.push(["What happened since you last saw this conversation:", ...delta.map(render)].join("\n"));
      const files = filesTouched(delta);
      if (files.length) parts.push(`Files touched since then: ${files.join(", ")}`);
    } else {
      const first = msgs.find((m) => m.role === "user");
      if (first) parts.push(`Task (first user request):\n${escapeSlash(trunc(first.content.trim(), MAX_MSG))}`);
      parts.push([`Recent transcript (last ${RECENT} messages):`, ...msgs.slice(-RECENT).map(render)].join("\n"));
      const files = filesTouched(msgs);
      if (files.length) parts.push(`Files touched: ${files.join(", ")}`);
    }
    if (i.gitSummary) parts.push(`Current repository state:\n${i.gitSummary}`);
    parts.push("[End of Roots handoff]");
    // Handoff text goes to another vendor's agent: scrub anything credential-shaped (transcript, git output).
    return { content: redactSecrets(parts.join("\n\n")), uptoSeq: latest };
  }
}
