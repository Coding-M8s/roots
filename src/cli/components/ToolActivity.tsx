import React from "react";
import { Box, Text } from "ink";
import type { ToolCallState } from "../../core/controller.ts";
import { theme } from "../theme.ts";
import { useSpinner } from "../hooks.ts";
import { showTool, type ToolDisplay } from "../toolDisplay.ts";

export function ToolLine({ tool }: { tool: ToolCallState }) {
  const running = tool.status === "running" || tool.status === "pending";
  const spin = useSpinner(running);
  const color = tool.status === "failed" ? theme().error : theme().leaf;
  return (
    <Box>
      <Text color={color}>{running ? `${spin} ` : "⏺ "}</Text>
      <Text dimColor={!running} wrap="truncate-end">{tool.title}</Text>
      {tool.status === "failed" && <Text color={theme().error}> (failed)</Text>}
    </Box>
  );
}

/** Running tools plus the last few finished ones from the live turn. */
export function ToolActivity({ tools, mode }: { tools: Record<string, ToolCallState>; mode: ToolDisplay }) {
  const all = Object.values(tools).filter((tool) => showTool(mode, tool.status === "failed"));
  const running = all.filter((t) => t.status === "running" || t.status === "pending");
  const done = all.filter((t) => t.status === "completed" || t.status === "failed").slice(-3);
  const hidden = all.length - running.length - done.length;
  return (
    <Box flexDirection="column">
      {hidden > 0 && <Text dimColor>  … {hidden} earlier tool call{hidden > 1 ? "s" : ""}</Text>}
      {[...done, ...running].map((t) => <ToolLine key={t.toolCallId} tool={t} />)}
    </Box>
  );
}
