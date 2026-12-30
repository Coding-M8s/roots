import React from "react";
import { Box, Text, useWindowSize } from "ink";
import type { ActiveTurn } from "../../core/controller.ts";
import { theme } from "../theme.ts";
import { useSpinner } from "../hooks.ts";
import { lightMarkdown } from "../markdown.ts";
import { ToolActivity } from "./ToolActivity.tsx";
import { showTool, type ToolDisplay } from "../toolDisplay.ts";

/** Tail of text that fits `maxRows` terminal rows at `width` columns. */
export function tailRows(text: string, width: number, maxRows: number): { text: string; cut: boolean } {
  const lines = text.split("\n");
  let rows = 0;
  let start = lines.length;
  while (start > 0) {
    const r = Math.max(1, Math.ceil(lines[start - 1]!.length / Math.max(1, width)));
    if (rows + r > maxRows && start < lines.length) break;
    rows += r;
    start--;
    if (rows >= maxRows) break;
  }
  return { text: lines.slice(start).join("\n"), cut: start > 0 };
}

/** Only the live turn. Finalized output moves into <Static> via the transcript store. */
export function ActiveStreamingResponse({ turn, reasoning, tools = "all" }: { turn: ActiveTurn; reasoning?: string; tools?: ToolDisplay }) {
  const { columns, rows } = useWindowSize();
  const spin = useSpinner(true);
  const hasTools = Object.values(turn.tools).some((tool) => showTool(tools, tool.status === "failed"));
  const budget = Math.max(4, rows - 12);
  const t = tailRows(lightMarkdown(turn.text).trimEnd(), Math.max(10, columns - 2), budget);
  return (
    <Box flexDirection="column" marginTop={1}>
      {t.text.trim() ? (
        <Box>
          <Text color={theme().leaf}>{"⏺ "}</Text>
          <Box flexDirection="column" flexShrink={1}>
            {t.cut && <Text dimColor>…</Text>}
            <Text>{t.text}</Text>
          </Box>
        </Box>
      ) : null}
      {hasTools && <ToolActivity tools={turn.tools} mode={tools} />}
      {!t.text.trim() && !hasTools && !turn.permission && (
        <Text dimColor>{spin} {reasoning ?? "Thinking…"}</Text>
      )}
      {(t.text.trim() || hasTools) && reasoning && <Text dimColor italic>{spin} {reasoning}</Text>}
    </Box>
  );
}
