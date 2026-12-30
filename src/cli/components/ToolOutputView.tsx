import React, { useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import { useShortcuts } from "../keyBindings.ts";
import type { SavedToolOutput } from "../toolDisplay.ts";

const segmenter = new Intl.Segmenter();

function wrapOutput(text: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let cells = 0;
    let row = "";
    for (const { segment } of segmenter.segment(line)) {
      const size = Bun.stringWidth(segment);
      if (cells + size > width && row) {
        rows.push(row);
        row = "";
        cells = 0;
      }
      row += segment;
      cells += size;
    }
    rows.push(row);
  }
  return rows;
}

export function ToolOutputView({
  outputs, isActive, onClose,
}: { outputs: SavedToolOutput[]; isActive: boolean; onClose: () => void }) {
  const shortcuts = useShortcuts("output");
  const { columns, rows: height } = useWindowSize();
  const [call, setCall] = useState(0);
  const [offset, setOffset] = useState(0);
  const current = outputs[call]!;
  const rows = useMemo(() => wrapOutput(current.text || "No output saved.", Math.max(1, columns - 2)), [current, columns]);
  const page = Math.max(1, height - 9);
  const last = Math.max(0, rows.length - page);
  const start = Math.min(offset, last);
  const move = (delta: number) => setOffset(Math.max(0, Math.min(last, start + delta)));
  useInput((input, key) => {
    const action = shortcuts.action(input, key);
    if (action === "close") onClose();
    else if (action === "previous") move(-1);
    else if (action === "next") move(1);
    else if (action === "page-up") move(-page);
    else if (action === "page-down") move(page);
    else if (action === "first") setOffset(0);
    else if (action === "last") setOffset(last);
    else if (action === "newer-call" || action === "older-call") {
      setCall((i) => Math.max(0, Math.min(outputs.length - 1, i + (action === "older-call" ? 1 : -1))));
      setOffset(0);
    }
  }, { isActive });

  if (!isActive) return null;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold wrap="truncate-end">Tool output · {current.title}</Text>
      {rows.slice(start, start + page).map((row, i) => <Text key={start + i}>{row || " "}</Text>)}
      <Text dimColor wrap="truncate-end">
        {start + 1}–{Math.min(start + page, rows.length)} of {rows.length} · ↑/↓ scroll · ←/→ call {call + 1}/{outputs.length} · Esc close
      </Text>
    </Box>
  );
}
