import { messageMeta } from "../core/controller.ts";
import type { EventRow, MessageRow } from "../storage/repositories.ts";
import { printable } from "./format.ts";

export type ToolDisplay = "all" | "failed" | "none";

export function toolDisplay(value: unknown): ToolDisplay {
  return value === "failed" || value === "none" ? value : "all";
}

export function showTool(mode: ToolDisplay, failed: boolean): boolean {
  return mode === "all" || (mode === "failed" && failed);
}


export interface SavedToolOutput {
  id: string;
  title: string;
  text: string;
}

const outputKey = (turnId: string | null, toolCallId: string) => JSON.stringify([turnId, toolCallId]);
const cleanLine = (text: string) => printable(Bun.stripANSI(text));

export function recentToolOutputs(messages: MessageRow[], events: EventRow[]): SavedToolOutput[] {
  const recent = messages.filter((m) => m.role === "tool").slice(-20).reverse();
  const byKey = new Map<string, { updates: string[]; final?: string }>();
  for (const row of recent) {
    const id = messageMeta(row).toolCallId;
    if (typeof id === "string") byKey.set(outputKey(row.turnId, id), { updates: [] });
  }
  const turns = new Set(recent.map((row) => row.turnId));
  for (const event of events) {
    if (!turns.has(event.turnId) || (event.type !== "tool.completed" && event.type !== "tool.updated")) continue;
    const payload = JSON.parse(event.payloadJson) as { toolCallId?: string; output?: string };
    if (typeof payload.toolCallId !== "string" || typeof payload.output !== "string") continue;
    const output = byKey.get(outputKey(event.turnId, payload.toolCallId));
    if (!output) continue;
    if (event.type === "tool.completed") output.final = payload.output;
    else output.updates.push(payload.output);
  }
  return recent.map((row) => {
    const id = messageMeta(row).toolCallId;
    const saved = typeof id === "string" ? byKey.get(outputKey(row.turnId, id)) : undefined;
    const streamed = saved?.updates.join("") ?? "";
    const final = saved?.final;
    // The event store may have clipped the aggregate while retaining the streamed pieces.
    const text = final?.endsWith("…") && streamed.startsWith(final.slice(0, -1)) && streamed.length > final.length
      ? streamed : final || streamed;
    return { id: row.id, title: cleanLine(row.content), text: Bun.stripANSI(text).split(/\r?\n/).map(printable).join("\n") };
  });
}
