import React, { useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { DiffResult } from "../../core/git.ts";
import { theme } from "../theme.ts";
import { useShortcuts } from "../keyBindings.ts";
import { printable } from "../format.ts";

export interface ReviewComment { file: string; line?: number; text: string; code: string }
interface Row { text: string; kind: "file" | "hunk" | "add" | "del" | "ctx"; file: string; line?: number }

/** Split a unified diff into rows that know their file and new-file line number. */
export function diffRows(patch: string): Row[] {
  const rows: Row[] = [];
  let file = "";
  let next = 0;
  let inHunk = false;
  for (const raw of patch.replace(/\n$/, "").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      const m = / "?b\/(.*?)"?$/.exec(raw);
      file = m ? m[1]! : raw.slice(11);
      rows.push({ text: printable(file), kind: "file", file });
    } else if (raw.startsWith("@@")) {
      inHunk = true;
      next = Number(/\+(\d+)/.exec(raw)?.[1] ?? 1);
      rows.push({ text: printable(raw), kind: "hunk", file });
    } else if (inHunk) {
      const c = raw[0];
      const text = printable(raw);
      if (c === "+") rows.push({ text, kind: "add", file, line: next++ });
      else if (c === "-") rows.push({ text, kind: "del", file, line: next });
      else if (c === "\\") rows.push({ text, kind: "ctx", file });
      else rows.push({ text, kind: "ctx", file, line: next++ });
    } else if (raw.startsWith("+++ b/")) {
      const last = rows[rows.length - 1];
      file = raw.slice(6).replace(/\t$/, "");
      if (last?.kind === "file") { last.file = file; last.text = printable(file); }
    } else if (/^(new file|deleted file|rename |Binary files)/.test(raw)) rows.push({ text: printable(`  ${raw}`), kind: "ctx", file });
  }
  return rows;
}

const rowColor = (k: Row["kind"]) => { const t = theme(); return k === "file" ? t.accent : k === "hunk" ? t.hunk : k === "add" ? t.add : k === "del" ? t.del : undefined; };

function diffMatches(rows: Row[], query: string): number[] {
  const term = query.toLowerCase();
  if (!term) return [];
  const matches: number[] = [];
  rows.forEach((row, i) => {
    if (row.text.toLowerCase().includes(term)) matches.push(i);
  });
  return matches;
}

type Entry = { kind: "comment" | "search"; text: string };

/** Search and comment on a diff without changing the file's original line coordinates. */
export function DiffView({ title, diff, onClose, isActive = true }: { title: string; diff: DiffResult; onClose: (comments: ReviewComment[]) => void; isActive?: boolean }) {
  const shortcuts = useShortcuts("diff");
  const entryShortcuts = useShortcuts("diff-entry");
  const { rows: height, columns } = useWindowSize();
  const regular = useMemo(() => diffRows(diff.patch), [diff.patch]);
  const filtered = useMemo(() => diff.withoutWhitespace && diffRows(diff.withoutWhitespace.patch), [diff.withoutWhitespace]);
  const [hideSpaces, setHideSpaces] = useState(false);
  const visibleDiff = hideSpaces && diff.withoutWhitespace ? diff.withoutWhitespace : diff;
  const rows = hideSpaces && filtered ? filtered : regular;
  const [at, setAt] = useState(0);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [entry, setEntry] = useState<Entry>();
  const [query, setQuery] = useState("");
  const matches = useMemo(() => diffMatches(rows, query), [rows, query]);
  const focusedMatch = matches.indexOf(at);
  const page = Math.max(5, (height || 24) - 9);
  const go = (i: number) => setAt(Math.max(0, Math.min(rows.length - 1, i)));
  const file = (d: 1 | -1) => { for (let i = at + d; i >= 0 && i < rows.length; i += d) if (rows[i]!.kind === "file") return go(i); };
  const toggleWhitespace = () => {
    if (!filtered) return;
    const selected = rows[at];
    const next = hideSpaces ? regular : filtered;
    const exact = selected ? next.findIndex((row) => row.file === selected.file && row.line === selected.line && row.text === selected.text) : -1;
    const sameFile = selected ? next.findIndex((row) => row.file === selected.file && (selected.line === undefined || (row.line !== undefined && row.line >= selected.line))) : -1;
    setAt(exact >= 0 ? exact : sameFile >= 0 ? sameFile : Math.max(0, Math.min(next.length - 1, at)));
    setHideSpaces(!hideSpaces);
  };

  useInput((input, key) => {
    if (entry) {
      const action = entryShortcuts.action(input, key);
      if (action === "close") setEntry(undefined);
      else if (action === "accept") {
        const text = entry.text.trim();
        if (entry.kind === "comment") {
          const row = rows[at];
          if (row?.file && text) setComments((c) => [...c, { file: row.file, line: row.line, text, code: row.text }]);
        } else {
          setQuery(text);
          const hits = diffMatches(rows, text);
          const match = hits.find((index) => index >= at) ?? hits[0];
          if (match !== undefined) go(match);
        }
        setEntry(undefined);
      } else if (action === "backspace") setEntry({ ...entry, text: [...entry.text].slice(0, -1).join("") });
      else if (!key.ctrl && !key.meta && input) setEntry({ ...entry, text: entry.text + input.replace(/[\r\n]+/g, " ") });
      return;
    }
    const action = shortcuts.action(input, key);
    if (action === "close") onClose(comments);
    else if (action === "previous") go(at - 1);
    else if (action === "next") go(at + 1);
    else if (action === "page-up") go(at - page);
    else if (action === "page-down") go(at + page);
    else if (action === "next-file") file(1);
    else if (action === "previous-file") file(-1);
    else if (action === "first") go(0);
    else if (action === "last") go(rows.length - 1);
    else if (action === "comment" && rows[at]?.file) setEntry({ kind: "comment", text: "" });
    else if (action === "search") setEntry({ kind: "search", text: "" });
    else if (action === "whitespace") toggleWhitespace();
    else if (action === "previous-match" || action === "next-match") {
      const match = action === "next-match"
        ? matches.find((index) => index > at) ?? matches[0]
        : matches.findLast((index) => index < at) ?? matches.at(-1);
      if (match !== undefined) go(match);
    }
  }, { isActive });

  if (!isActive) return null;
  const start = Math.max(0, Math.min(at - Math.floor(page / 2), rows.length - page));
  const files = hideSpaces ? rows.filter((row) => row.kind === "file").length : visibleDiff.files.length;
  const adds = hideSpaces ? rows.filter((row) => row.kind === "add").length : visibleDiff.files.reduce((n, f) => n + f.additions, 0);
  const dels = hideSpaces ? rows.filter((row) => row.kind === "del").length : visibleDiff.files.reduce((n, f) => n + f.deletions, 0);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={theme().accent}>{title} <Text dimColor>{files} file{files === 1 ? "" : "s"}</Text> <Text color={theme().add}>+{adds}</Text> <Text color={theme().error}>-{dels}</Text>{hideSpaces ? <Text dimColor> · whitespace hidden</Text> : null}</Text>
      {!rows.length && hideSpaces ? <Text dimColor>No changes after ignoring whitespace.</Text> : null}
      {rows.slice(start, start + page).map((r, k) => {
        const i = start + k;
        const hitAt = i === at && focusedMatch !== -1 ? r.text.toLowerCase().indexOf(query.toLowerCase()) : -1;
        const text = hitAt >= Math.max(5, columns - 10) ? `… ${r.text.slice(hitAt - 5)}` : r.text;
        return (
          <Text key={i} wrap="truncate-end" color={rowColor(r.kind)} bold={r.kind === "file"} inverse={i === at} dimColor={r.kind === "ctx"}>
            {text || " "}{comments.some((c) => c.file === r.file && c.line === r.line && (c.line !== undefined || c.code === r.text)) ? "  ◆" : ""}
          </Text>
        );
      })}
      {visibleDiff.truncated && <Text color={theme().warn}>The diff is too large to show in full.</Text>}
      {query && entry?.kind !== "search" && <Text dimColor wrap="truncate-end">
        {matches.length ? `${focusedMatch < 0 ? "" : `${focusedMatch + 1} of `}${matches.length} match${matches.length === 1 ? "" : "es"}` : "No matches"} for {printable(query)}
      </Text>}
      {entry
        ? <Text color={theme().select}>{entry.kind === "search" ? "Search" : "Comment"}: {printable(entry.text)}<Text inverse> </Text></Text>
        : <Text dimColor wrap="truncate-end">
          ↑/↓ line · {shortcuts.label("search")} search · {shortcuts.label("previous-match")}/{shortcuts.label("next-match")} matches{filtered ? ` · ${shortcuts.label("whitespace")} whitespace` : ""} · c comment · q close{comments.length ? ` and add ${comments.length} comment${comments.length > 1 ? "s" : ""}` : ""}
        </Text>}
    </Box>
  );
}

export function commentsToPrompt(comments: ReviewComment[]): string {
  return ["Review comments:", ...comments.map((c) => `- ${c.file}${c.line ? `:${c.line}` : ""}: ${c.text}\n  \`${c.code.replace(/`/g, "'").trim().slice(0, 160)}\``)].join("\n");
}
