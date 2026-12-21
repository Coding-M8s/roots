import React, { useEffect, useReducer, useRef } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { theme } from "../theme.ts";
import { useShortcuts } from "../keyBindings.ts";
import { printable } from "../format.ts";
import { filterCommands } from "../slash.ts";
import { SlashCommandMenu } from "./SlashCommandMenu.tsx";

export interface ComposerProps {
  busy: boolean;
  /** When false (pickers / permission prompt own the keyboard) the composer ignores input. */
  active?: boolean;
  /** Previously submitted prompts, oldest first. */
  history?: string[];
  onSubmit: (text: string) => void;
  /** Esc / Ctrl+C while a turn is running. */
  onInterrupt: () => void;
  /** Double Ctrl+C on empty input, or Ctrl+D. */
  onExit: () => void;
  /** Ctrl+T while a turn runs: give the text to the agent now instead of queueing it. */
  onSteer?: (text: string) => void;
  /** Ctrl+S: store the draft, or (with nothing typed) get the last stored one back. */
  onStash?: (text: string) => string | undefined;
  /** Ctrl+O opens recent tool output. */
  onToolOutput?: () => void;
  /** Ctrl+X opens the prompt in an external editor. */
  onEditPrompt?: (text: string) => Promise<string | undefined>;
  /** Ctrl+V / Alt+V: attach an image from the clipboard. */
  onPasteImage?: () => void;
  /** Pasted text; return true when it was handled (e.g. a dropped image). */
  onPasteText?: (text: string) => boolean;
  canSendEmpty?: boolean;
  onInlinePaste?: () => string | undefined;
  /** Project files for completing "@part". */
  findFiles?: (part: string) => string[];
  /** Text to put in the composer. A new `id` applies it; text already typed is kept in front. */
  insert?: { id: number; text: string };
}

const MAX_LINES = 10;

interface Buf { v: string; c: number; menu: number; hist: number; draft: string; menuOff: boolean; armed: boolean }

export function PromptComposer({ busy, active = true, history = [], onSubmit, onInterrupt, onExit, onSteer, onStash, onToolOutput, onEditPrompt, onPasteImage, onPasteText, canSendEmpty, onInlinePaste, findFiles, insert: ins }: ComposerProps) {
  const shortcuts = useShortcuts("composer");
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const b = useRef<Buf>({ v: "", c: 0, menu: 0, hist: -1, draft: "", menuOff: false, armed: false }).current;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const editing = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);

  const set = (v: string, c = v.length) => { b.v = v; b.c = Math.max(0, Math.min(c, v.length)); b.menu = 0; b.menuOff = false; b.armed = false; bump(); };
  const insert = (s: string) => set(b.v.slice(0, b.c) + s + b.v.slice(b.c), b.c + s.length);

  useEffect(() => { if (ins) set(b.v.trim() ? `${b.v.trimEnd()}\n\n${ins.text}` : ins.text); }, [ins?.id]);

  /** The "@part" being typed at the cursor, if any. */
  const mention = () => {
    const m = /(?:^|\s)@([^\s"@]*)$/.exec(b.v.slice(0, b.c));
    return m && !b.menuOff ? { part: m[1]!, start: b.c - m[1]!.length - 1 } : undefined;
  };
  const files = (): string[] => { const m = mention(); return m && findFiles ? findFiles(m.part) : []; };
  const pickFile = (f: string) => {
    const m = mention()!;
    const text = /\s/.test(f) ? `@"${f}" ` : `@${f} `;
    set(b.v.slice(0, m.start) + text + b.v.slice(b.c), m.start + text.length);
  };

  const menuOpen = () => !b.menuOff && b.v.startsWith("/") && !/\s/.test(b.v) && filterCommands(b.v).length > 0;

  const submit = (text: string) => {
    const t = text.trim();
    if (!t && !canSendEmpty) return;
    b.hist = -1; b.draft = "";
    set("");
    onSubmit(t);
  };

  const lineInfo = () => {
    const before = b.v.slice(0, b.c);
    const row = before.split("\n").length - 1;
    const col = before.length - (before.lastIndexOf("\n") + 1);
    return { row, col, rows: b.v.split("\n") };
  };

  useInput((input, key) => {
    if (editing.current) return;
    const action = shortcuts.action(input, key);
    if (action === "edit-prompt" && onEditPrompt) {
      editing.current = true;
      void onEditPrompt(b.v).then((saved) => {
        if (saved !== undefined) set(saved);
      }).finally(() => { editing.current = false; });
      return;
    }
    // --- exit / interrupt -------------------------------------------------
    if (action === "cancel-or-exit") {
      if (b.v) { set(""); return; }
      if (busy) { onInterrupt(); return; }
      if (b.armed) { onExit(); return; }
      b.armed = true; bump();
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { b.armed = false; bump(); }, 2000);
      return;
    }
    if (action === "exit") { if (!b.v) onExit(); return; }
    if (action === "steer") { const t = b.v.trim(); if ((t || canSendEmpty) && onSteer) { b.hist = -1; b.draft = ""; set(""); onSteer(t); } return; }
    if (action === "tool-output") { onToolOutput?.(); return; }
    if (action === "store-draft") { if (onStash) { const back = onStash(b.v); set(back ?? ""); } return; }
    if (action === "insert-paste" && onInlinePaste) {
      const text = onInlinePaste();
      if (text !== undefined) insert(text);
      return;
    }
    if (action === "paste-image" || action === "insert-paste") { onPasteImage?.(); return; }
    if (action === "interrupt") {
      if (busy) onInterrupt();
      else if (menuOpen() || files().length) { b.menuOff = true; bump(); }
      return;
    }

    // --- newline / submit ---------------------------------------------------
    if (action === "newline") { insert("\n"); return; }
    if (action === "send") {
      if (menuOpen()) {
        const list = filterCommands(b.v);
        const cmd = list[Math.min(b.menu, list.length - 1)]!;
        if (b.v === `/${cmd.name}`) { submit(b.v); return; }
        if (cmd.args && cmd.argRequired) { set(`/${cmd.name} `); return; }
        submit(`/${cmd.name}`);
        return;
      }
      const fl = files();
      if (fl.length && mention()!.part !== fl[Math.min(b.menu, fl.length - 1)]) { pickFile(fl[Math.min(b.menu, fl.length - 1)]!); return; }
      if (b.c === b.v.length && b.v.endsWith("\\")) { set(b.v.slice(0, -1) + "\n"); return; }
      submit(b.v);
      return;
    }

    // --- menu / history / cursor -------------------------------------------
    if (action === "complete") {
      if (menuOpen()) {
        const list = filterCommands(b.v);
        const cmd = list[Math.min(b.menu, list.length - 1)]!;
        set(`/${cmd.name}${cmd.args ? " " : ""}`);
      } else { const fl = files(); if (fl.length) pickFile(fl[Math.min(b.menu, fl.length - 1)]!); }
      return;
    }
    if (action === "previous") {
      const n = menuOpen() ? filterCommands(b.v).length : files().length;
      if (n) { b.menu = (b.menu - 1 + n) % n; bump(); return; }
      const { row, col, rows } = lineInfo();
      if (row > 0) {
        const prev = rows[row - 1]!;
        const start = rows.slice(0, row - 1).join("\n").length + (row - 1 > 0 ? 1 : 0);
        b.c = start + Math.min(col, prev.length); bump(); return;
      }
      if (!history.length) return;
      if (b.hist === -1) b.draft = b.v;
      b.hist = Math.min(history.length - 1, b.hist + 1);
      const v = history[history.length - 1 - b.hist]!;
      b.v = v; b.c = v.length; b.menuOff = true; bump();
      return;
    }
    if (action === "next") {
      const n = menuOpen() ? filterCommands(b.v).length : files().length;
      if (n) { b.menu = (b.menu + 1) % n; bump(); return; }
      const { row, col, rows } = lineInfo();
      if (row < rows.length - 1) {
        const start = rows.slice(0, row + 1).join("\n").length + 1;
        b.c = start + Math.min(col, rows[row + 1]!.length); bump(); return;
      }
      if (b.hist === -1) return;
      b.hist--;
      const v = b.hist === -1 ? b.draft : history[history.length - 1 - b.hist]!;
      b.v = v; b.c = v.length; b.menuOff = true; bump();
      return;
    }
    if (action === "left") { b.c = Math.max(0, b.c - 1); bump(); return; }
    if (action === "right") { b.c = Math.min(b.v.length, b.c + 1); bump(); return; }
    if (action === "home") { b.c = b.v.lastIndexOf("\n", b.c - 1) + 1; bump(); return; }
    if (action === "end") {
      const nl = b.v.indexOf("\n", b.c);
      b.c = nl === -1 ? b.v.length : nl; bump(); return;
    }
    if (action === "delete-start") { const s = b.v.lastIndexOf("\n", b.c - 1) + 1; set(b.v.slice(0, s) + b.v.slice(b.c), s); return; }
    if (action === "delete-end") { const nl = b.v.indexOf("\n", b.c); set(b.v.slice(0, b.c) + (nl === -1 ? "" : b.v.slice(nl)), b.c); return; }
    if (action === "delete-word") {
      const m = /\S*\s*$/.exec(b.v.slice(0, b.c));
      const s = m ? b.c - m[0].length : b.c;
      set(b.v.slice(0, s) + b.v.slice(b.c), s); return;
    }
    // Terminals commonly send DEL (0x7f) for Backspace, which Ink reports as key.delete.
    if (action === "backspace") { if (b.c > 0) set(b.v.slice(0, b.c - 1) + b.v.slice(b.c), b.c - 1); return; }
    if (key.ctrl || key.meta || !input) return;
    insert(input.replace(/\r\n?/g, "\n"));
  }, { isActive: active });

  // Bracketed paste arrives as one string; keep it verbatim.
  usePaste((text) => { if (editing.current || onPasteText?.(text)) return; insert(text.replace(/\r\n?/g, "\n")); }, { isActive: active });

  // --- render ---------------------------------------------------------------
  const { row, col, rows } = lineInfo();
  const first = Math.max(0, Math.min(rows.length - MAX_LINES, row - MAX_LINES + 1));
  const visible = rows.slice(first, first + MAX_LINES);
  const list = menuOpen() ? filterCommands(b.v) : [];
  const fileList = active && !list.length ? files() : [];

  return (
    <Box flexDirection="column">
      <Box borderStyle="single" borderColor={theme().border} borderLeft={false} borderRight={false} flexDirection="column">
        {first > 0 && <Text dimColor>  … {first} earlier line{first > 1 ? "s" : ""}</Text>}
        {visible.map((ln, k) => {
          const r = first + k;
          const prefix = r === 0 ? "> " : "  ";
          const hasCursor = active && r === row;
          return (
            <Text key={r} color={undefined}>
              <Text color={theme().leaf}>{prefix}</Text>
              {hasCursor ? (
                <>
                  {printable(ln.slice(0, col))}
                  <Text inverse>{printable(ln[col] ?? " ")}</Text>
                  {printable(ln.slice(col + 1))}
                </>
              ) : printable(ln)}
              {r === 0 && !b.v ? <Text dimColor> {canSendEmpty ? "Enter sends the attached text" : busy ? `Type your next message: ${shortcuts.label("send")} queues it, ${shortcuts.label("steer")} sends it now` : "Ask anything, or type / for commands"}</Text> : null}
            </Text>
          );
        })}
      </Box>
      {b.armed ? <Text dimColor>Press {shortcuts.label("cancel-or-exit")} again to exit</Text> : null}
      {list.length > 0 && <SlashCommandMenu query={b.v} selected={Math.min(b.menu, list.length - 1)} commands={list} />}
      {fileList.map((f, i) => <Text key={f} wrap="truncate-end" color={i === Math.min(b.menu, fileList.length - 1) ? theme().leaf : undefined} dimColor={i !== b.menu}>{i === Math.min(b.menu, fileList.length - 1) ? "❯ " : "  "}{f}</Text>)}
    </Box>
  );
}

