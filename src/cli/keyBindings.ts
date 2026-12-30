import { createContext, useContext } from "react";
import type { Key } from "ink";

interface Shortcut {
  keys: readonly string[];
  label: string;
  editable?: boolean;
}

const map = {
  composer: {
    send: { keys: ["enter"], label: "Send or queue a message" },
    newline: { keys: ["shift+enter", "alt+enter", "ctrl+j"], label: "Insert a new line" },
    "cancel-or-exit": { keys: ["ctrl+c"], label: "Clear input, stop work, or press twice to exit" },
    interrupt: { keys: ["esc"], label: "Stop work or close suggestions" },
    exit: { keys: ["ctrl+d"], label: "Exit on empty input" },
    steer: { keys: ["ctrl+t"], label: "Send into the running turn", editable: true },
    "tool-output": { keys: ["ctrl+o"], label: "Open saved tool output", editable: true },
    "edit-prompt": { keys: ["ctrl+x"], label: "Edit the prompt in your editor", editable: true },
    "store-draft": { keys: ["ctrl+s"], label: "Store or restore a draft", editable: true },
    "paste-image": { keys: ["ctrl+v"], label: "Attach a clipboard image", editable: true },
    "insert-paste": { keys: ["alt+v"], label: "Insert the last text attachment or attach a clipboard image", editable: true },
    complete: { keys: ["tab", "shift+tab"], label: "Complete a command or file name" },
    previous: { keys: ["up"], label: "Move up or show an older prompt" },
    next: { keys: ["down"], label: "Move down or show a newer prompt" },
    left: { keys: ["left"], label: "Move left" },
    right: { keys: ["right"], label: "Move right" },
    home: { keys: ["home", "ctrl+a"], label: "Move to line start" },
    end: { keys: ["end", "ctrl+e"], label: "Move to line end" },
    "delete-start": { keys: ["ctrl+u"], label: "Delete to line start", editable: true },
    "delete-end": { keys: ["ctrl+k"], label: "Delete to line end", editable: true },
    "delete-word": { keys: ["ctrl+w"], label: "Delete the preceding word", editable: true },
    backspace: { keys: ["backspace", "delete"], label: "Delete the preceding character" },
  },
  picker: {
    previous: { keys: ["up", "ctrl+p"], label: "Previous item" },
    next: { keys: ["down", "tab", "shift+tab", "ctrl+n"], label: "Next item" },
    accept: { keys: ["enter"], label: "Choose the item" },
    close: { keys: ["esc", "ctrl+c"], label: "Close the picker" },
    backspace: { keys: ["backspace", "delete"], label: "Erase a filter character" },
  },
  permission: {
    previous: { keys: ["up", "k"], label: "Previous option" },
    next: { keys: ["down", "j", "tab", "shift+tab"], label: "Next option" },
    option: { keys: ["digit"], label: "Highlight an option by number" },
    accept: { keys: ["enter"], label: "Answer with the highlighted option" },
    close: { keys: ["esc"], label: "Deny or cancel" },
  },
  question: {
    previous: { keys: ["up"], label: "Previous answer" },
    next: { keys: ["down", "tab", "shift+tab"], label: "Next answer" },
    option: { keys: ["digit"], label: "Highlight an answer by number" },
    toggle: { keys: ["space"], label: "Tick a multi-choice answer" },
    accept: { keys: ["enter"], label: "Confirm the answer" },
    close: { keys: ["esc"], label: "Dismiss the question" },
    backspace: { keys: ["backspace", "delete"], label: "Erase a typed character" },
  },
  confirm: {
    accept: { keys: ["y", "shift+y"], label: "Confirm" },
    close: { keys: ["n", "shift+n", "esc", "enter", "ctrl+c"], label: "Decline" },
  },
  diff: {
    previous: { keys: ["up", "k"], label: "Scroll up" },
    next: { keys: ["down", "j"], label: "Scroll down" },
    "page-up": { keys: ["pageup", "ctrl+b"], label: "Go up a page" },
    "page-down": { keys: ["pagedown", "space"], label: "Go down a page" },
    "next-file": { keys: ["n", "tab", "shift+tab"], label: "Next file" },
    "previous-file": { keys: ["p"], label: "Previous file" },
    first: { keys: ["g", "home"], label: "First row" },
    last: { keys: ["shift+g", "end"], label: "Last row" },
    comment: { keys: ["c"], label: "Comment on the current line" },
    search: { keys: ["/"], label: "Search the diff" },
    "previous-match": { keys: ["["], label: "Previous search match" },
    "next-match": { keys: ["]"], label: "Next search match" },
    whitespace: { keys: ["w"], label: "Show or hide whitespace changes" },
    close: { keys: ["esc", "q", "ctrl+c"], label: "Close the diff" },
  },
  "diff-entry": {
    close: { keys: ["esc"], label: "Discard the comment or search" },
    accept: { keys: ["enter"], label: "Save the comment or run the search" },
    backspace: { keys: ["backspace", "delete"], label: "Erase a typed character" },
  },
  output: {
    previous: { keys: ["up"], label: "Scroll up" },
    next: { keys: ["down"], label: "Scroll down" },
    "page-up": { keys: ["pageup"], label: "Go up a page" },
    "page-down": { keys: ["pagedown"], label: "Go down a page" },
    first: { keys: ["home"], label: "First row" },
    last: { keys: ["end"], label: "Last row" },
    "newer-call": { keys: ["left"], label: "Newer tool call" },
    "older-call": { keys: ["right"], label: "Older tool call" },
    close: { keys: ["esc", "q", "ctrl+c"], label: "Close tool output" },
  },
} satisfies Record<string, Record<string, Shortcut>>;

type Scope = keyof typeof map;
const shortcuts: Record<Scope, Record<string, Shortcut>> = map;
export type KeyBindings = Record<string, string>;
export const KEY_BINDINGS_PREF = "keyBindings";
export const KeyBindingsContext = createContext<KeyBindings>({});

const SPECIAL = [
  ["upArrow", "up"], ["downArrow", "down"], ["leftArrow", "left"], ["rightArrow", "right"],
  ["pageUp", "pageup"], ["pageDown", "pagedown"], ["home", "home"], ["end", "end"],
  ["return", "enter"], ["escape", "esc"], ["tab", "tab"], ["backspace", "backspace"], ["delete", "delete"],
] as const;
const CHANGEABLE_KEY = /^(ctrl|alt)\+[a-z]$/;
const LEGACY_CONTROL: Record<string, string> = { "ctrl+h": "backspace", "ctrl+i": "tab", "ctrl+m": "enter" };

function stroke(input: string, key: Key): string {
  if (key.eventType === "release" || key.super || key.hyper) return "";
  if (input === "\n") return "ctrl+j";
  const special = SPECIAL.find(([field]) => key[field])?.[1];
  if (special === "esc") return "esc";
  if (!key.ctrl && !key.meta && !key.shift && /^[1-9]$/.test(input)) return "digit";
  if (!special && input.length !== 1) return "";
  const base = special ?? (input === " " ? "space" : input.toLowerCase());
  return [key.ctrl && "ctrl", key.meta && "alt", key.shift && "shift", base].filter(Boolean).join("+");
}

function bindingsFor(scope: Scope, action: string, bindings: KeyBindings): readonly string[] {
  const binding = shortcuts[scope][action];
  if (!binding) return [];
  return scope === "composer" && binding.editable && bindings[action] ? [bindings[action]!] : binding.keys;
}

function conflict(action: string, key: string, bindings: KeyBindings): string | undefined {
  const canonical = LEGACY_CONTROL[key] ?? key;
  return Object.keys(shortcuts.composer).find((other) => other !== action && bindingsFor("composer", other, bindings).includes(canonical));
}

export function readBindings(value: unknown): KeyBindings {
  if (!value || typeof value !== "object") return {};
  const result: KeyBindings = {};
  for (const [action, key] of Object.entries(value)) {
    if (Object.hasOwn(shortcuts.composer, action) && shortcuts.composer[action]?.editable &&
        typeof key === "string" && CHANGEABLE_KEY.test(key)) result[action] = key;
  }
  // Validate the complete set, so overrides may reuse a key another action moved away from.
  let invalid: string | undefined;
  while ((invalid = Object.keys(result).find((action) => conflict(action, result[action]!, result)))) delete result[invalid];
  return result;
}

export function changeBinding(bindings: KeyBindings, action: string, key: string): KeyBindings {
  const shortcut = Object.hasOwn(shortcuts.composer, action) ? shortcuts.composer[action] : undefined;
  if (!shortcut) throw new Error("Unknown shortcut. Use /keys to see the list.");
  if (!shortcut.editable) throw new Error("That shortcut is fixed.");
  if (key !== "default" && !CHANGEABLE_KEY.test(key)) throw new Error("Use Ctrl+letter or Alt+letter, or default to reset.");
  const clash = conflict(action, key === "default" ? shortcut.keys[0]! : key, bindings);
  if (clash) throw new Error(`That key already runs ${clash}.`);
  const next = { ...bindings };
  if (key === "default") delete next[action];
  else next[action] = key;
  return next;
}

function keyName(key: string): string {
  return key === "digit" ? "1–9" : key.split("+").map((part) => part[0]!.toUpperCase() + part.slice(1)).join("+");
}

export function keyLabel(scope: Scope, action: string, bindings: KeyBindings = {}): string {
  return bindingsFor(scope, action, bindings).map(keyName).join(" / ");
}

export function keyRows(bindings: KeyBindings, all = false): string[] {
  const scopes = all ? Object.keys(shortcuts) as Scope[] : ["composer"] as const;
  return scopes.flatMap((scope) => [
    ...(all ? [scope] : []),
    ...Object.entries(shortcuts[scope]).map(([action, shortcut]) =>
      `  ${keyLabel(scope, action, bindings).padEnd(24)} ${shortcut.label}${all && shortcut.editable ? ` (${action})` : ""}`),
  ]);
}

export function useShortcuts(scope: Scope) {
  const bindings = useContext(KeyBindingsContext);
  return {
    action(input: string, key: Key): string | undefined {
      const chord = stroke(input, key);
      return Object.keys(shortcuts[scope]).find((name) => bindingsFor(scope, name, bindings).includes(chord));
    },
    label: (action: string) => keyLabel(scope, action, bindings),
  };
}
