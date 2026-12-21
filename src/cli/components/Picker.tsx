import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { useShortcuts } from "../keyBindings.ts";
import { theme } from "../theme.ts";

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
  /** Group title row. Cannot be selected; hidden by a filter when no row under it matches. */
  header?: boolean;
  /** Text the filter looks at. Without it the label is used. */
  search?: string;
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
  /** Typing filters the list; Backspace edits the filter. */
  filter?: boolean;
  /** Rows to filter instead when the filter text matches no row of `items`. */
  fallback?: PickerItem[];
}

/** Rows that match the filter text, with the headers of groups that still have a row. */
export function filterItems(items: PickerItem[], q: string): PickerItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return items;
  const out: PickerItem[] = [];
  let head: PickerItem | undefined;
  for (const it of items) {
    if (it.header) { head = it; continue; }
    if (it.disabled || !(it.search ?? it.label).toLowerCase().includes(s)) continue;
    if (head) { out.push(head); head = undefined; }
    out.push(it);
  }
  return out;
}

const MAX_VISIBLE = 10;

/** Generic keyboard list. Disabled rows are shown dimmed and skipped by navigation. */
export function Picker({ title, subtitle, items: all, onSelect, onCancel, isActive = true, describe, filter, fallback }: PickerProps) {
  const shortcuts = useShortcuts("picker");
  const [q, setQ] = useState("");
  const view = (t: string) => { const r = filterItems(all, t); return r.length || !fallback ? r : filterItems(fallback, t); };
  const items = filter ? view(q) : all;
  const firstEnabled = Math.max(0, items.findIndex((i) => i.current && !i.disabled) >= 0
    ? items.findIndex((i) => i.current && !i.disabled) : items.findIndex((i) => !i.disabled));
  const [idx0, setIdx] = useState(firstEnabled);
  const idx = Math.min(idx0, Math.max(0, items.length - 1));
  const edit = (n: string) => { setQ(n); setIdx(Math.max(0, view(n).findIndex((i) => !i.disabled))); };
  const move = (d: 1 | -1) => {
    if (!items.some((i) => !i.disabled)) return;
    // Stops at the first and last row; it does not wrap around.
    let n = idx + d;
    while (n >= 0 && n < items.length && items[n]!.disabled) n += d;
    if (n < 0 || n >= items.length) return;
    setIdx(n);
  };
  useInput((input, key) => {
    const action = shortcuts.action(input, key);
    if (action === "previous") move(-1);
    else if (action === "next") move(1);
    else if (action === "accept") { const it = items[idx]; if (it && !it.disabled) onSelect(it); }
    else if (action === "close") onCancel();
    else if (filter && action === "backspace") edit(q.slice(0, -1));
    else if (filter && input && !key.ctrl && !key.meta) edit(q + input);
  }, { isActive });

  const start = Math.min(Math.max(0, idx - Math.floor(MAX_VISIBLE / 2)), Math.max(0, items.length - MAX_VISIBLE));
  const shown = items.slice(start, start + MAX_VISIBLE);
  const cur = items[idx];
  // In a long grouped list, keep the name of the group of the first shown row in view.
  const group = shown[0]?.header ? undefined : items.slice(0, start).findLast((i) => i.header);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={theme().accent}>{title}{filter && q ? <Text color={theme().leaf}>  filter: {q}</Text> : null}</Text>
      {subtitle && <Text dimColor>{subtitle}</Text>}
      {start > 0 && <Text dimColor>  ↑ more</Text>}
      {group && <Text bold>{group.label}</Text>}
      {shown.map((it, k) => {
        const i = start + k;
        const sel = i === idx;
        return (
          <Box key={it.id} flexDirection="column">
            <Text dimColor={!sel && !it.header} bold={it.header} color={sel && !it.disabled ? theme().leaf : undefined}>
              {it.header ? "" : sel ? "❯ " : "  "}{it.label}{it.current ? " (current)" : ""}
              {it.tag ? <Text dimColor> {it.tag}</Text> : null}
            </Text>
            {/* Second lines only for the highlighted row and rows that cannot be chosen (they say why), so the list stays short. */}
            {it.detail && (sel || (it.disabled && !it.header)) ? <Text dimColor wrap="truncate-end">    {it.detail}</Text> : null}
          </Box>
        );
      })}
      {start + MAX_VISIBLE < items.length && <Text dimColor>  ↓ more</Text>}
      {cur && describe?.(cur) ? <Text dimColor wrap="truncate-end">{describe(cur)}</Text> : null}
      {filter && !items.length ? <Text dimColor>  No match.</Text> : null}
      <Text dimColor>{filter ? "type to filter · " : ""}↑/↓ select · enter confirm · esc cancel</Text>
    </Box>
  );
}
