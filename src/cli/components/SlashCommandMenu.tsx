import React from "react";
import { Box, Text } from "ink";
import { COLORS } from "../branding.ts";
import { filterCommands, type SlashCommand } from "../slash.ts";

/** Filtered command list rendered under the composer. */
export function SlashCommandMenu({ query, selected, commands }: { query: string; selected: number; commands?: SlashCommand[] }) {
  const list = commands ?? filterCommands(query);
  if (!list.length) return null;
  const pad = Math.max(...list.map((c) => c.name.length + (c.args ? c.args.length + 1 : 0))) + 3;
  const start = Math.min(Math.max(0, selected - 3), Math.max(0, list.length - 7));
  return (
    <Box flexDirection="column">
      {list.slice(start, start + 7).map((c, k) => {
        const i = start + k;
        return (
          <Text key={c.name} color={i === selected ? COLORS.leaf : undefined} dimColor={i !== selected}>
            {i === selected ? "❯ " : "  "}{`/${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(pad + 1)}<Text dimColor>{c.description}</Text>
          </Text>
        );
      })}
    </Box>
  );
}
