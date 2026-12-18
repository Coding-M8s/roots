import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { COLORS } from "../branding.ts";

export interface PickerItem {
  id: string;
  label: string;
  /** Dim text after the label. */
  tag?: string;
  /** Dim second line. */
  detail?: string;
  /** Visible but cannot be selected. */
  disabled?: boolean;
  current?: boolean;
}

export interface PickerProps {
  title: string;
  subtitle?: string;
  items: PickerItem[];
  onSelect: (item: PickerItem) => void;
  onCancel: () => void;
  isActive?: boolean;
  /** Dim line under the list describing the highlighted row. */
  describe?: (item: PickerItem) => string | undefined;
}

const MAX_VISIBLE = 8;

/** Generic keyboard list. Disabled rows are shown dimmed and skipped by navigation. */
export function Picker({ title, subtitle, items, onSelect, onCancel, isActive = true, describe }: PickerProps) {
  const firstEnabled = Math.max(0, items.findIndex((i) => i.current && !i.disabled) >= 0
    ? items.findIndex((i) => i.current && !i.disabled) : items.findIndex((i) => !i.disabled));
  const [idx, setIdx] = useState(firstEnabled);
  const move = (d: 1 | -1) => {
    if (!items.some((i) => !i.disabled)) return;
    let n = idx;
    do { n = (n + d + items.length) % items.length; } while (items[n]!.disabled);
    setIdx(n);
  };
  useInput((input, key) => {
    if (key.upArrow || (key.ctrl && input === "p")) move(-1);
    else if (key.downArrow || (key.ctrl && input === "n") || key.tab) move(1);
    else if (key.return) { const it = items[idx]; if (it && !it.disabled) onSelect(it); }
    else if (key.escape || (key.ctrl && input === "c")) onCancel();
  }, { isActive });

  const start = Math.min(Math.max(0, idx - Math.floor(MAX_VISIBLE / 2)), Math.max(0, items.length - MAX_VISIBLE));
  const shown = items.slice(start, start + MAX_VISIBLE);
  const cur = items[idx];
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={COLORS.accent}>{title}</Text>
      {subtitle && <Text dimColor>{subtitle}</Text>}
      {start > 0 && <Text dimColor>  ↑ more</Text>}
      {shown.map((it, k) => {
        const i = start + k;
        const sel = i === idx;
        return (
          <Box key={it.id} flexDirection="column">
            <Text dimColor={it.disabled} color={sel && !it.disabled ? COLORS.leaf : undefined}>
              {sel ? "❯ " : "  "}{it.label}{it.current ? " (current)" : ""}
              {it.tag ? <Text dimColor> {it.tag}</Text> : null}
            </Text>
            {it.detail ? <Text dimColor wrap="truncate-end">    {it.detail}</Text> : null}
          </Box>
        );
      })}
      {start + MAX_VISIBLE < items.length && <Text dimColor>  ↓ more</Text>}
      {cur && describe?.(cur) ? <Text dimColor wrap="truncate-end">{describe(cur)}</Text> : null}
      <Text dimColor>↑/↓ select · enter confirm · esc cancel</Text>
    </Box>
  );
}
