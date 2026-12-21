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

/** Scrollable diff. `c` adds a comment on the current line; closing hands all comments back for the next message. */
export function DiffView({ title, diff, onClose, isActive = true }: { title: string; diff: DiffResult; onClose: (comments: ReviewComment[]) => void; isActive?: boolean }) {
  const shortcuts = useShortcuts("diff");
  const commentShortcuts = useShortcuts("diff-comment");
  const { rows: height } = useWindowSize();
  const rows = useMemo(() => diffRows(diff.patch), [diff]);
  const [at, setAt] = useState(0);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [draft, setDraft] = useState<string | undefined>();
  const page = Math.max(5, (height || 24) - 8);
  const go = (i: number) => setAt(Math.max(0, Math.min(rows.length - 1, i)));
  const file = (d: 1 | -1) => { for (let i = at + d; i >= 0 && i < rows.length; i += d) if (rows[i]!.kind === "file") return go(i); };
  useInput((input, key) => {
    if (draft !== undefined) {
      const action = commentShortcuts.action(input, key);
      if (action === "close") setDraft(undefined);
      else if (action === "accept") {
        const r = rows[at]!;
        if (draft.trim()) setComments((c) => [...c, { file: r.file, line: r.line, text: draft.trim(), code: r.text }]);
        setDraft(undefined);
      } else if (action === "backspace") setDraft((d) => [...(d ?? "")].slice(0, -1).join(""));
      else if (!key.ctrl && !key.meta && input) setDraft((d) => (d ?? "") + input.replace(/[\r\n]+/g, " "));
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
    else if (action === "comment" && rows[at] && rows[at]!.file) setDraft("");
  }, { isActive });

  const start = Math.max(0, Math.min(at - Math.floor(page / 2), rows.length - page));
  const adds = diff.files.reduce((n, f) => n + f.additions, 0);
  const dels = diff.files.reduce((n, f) => n + f.deletions, 0);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={theme().accent}>{title} <Text dimColor>{diff.files.length} file{diff.files.length === 1 ? "" : "s"}</Text> <Text color={theme().add}>+{adds}</Text> <Text color={theme().error}>-{dels}</Text></Text>
      {rows.slice(start, start + page).map((r, k) => {
        const i = start + k;
        return (
          <Text key={i} wrap="truncate-end" color={rowColor(r.kind)} bold={r.kind === "file"} inverse={i === at} dimColor={r.kind === "ctx"}>
            {r.text || " "}{comments.some((c) => c.file === r.file && c.line === r.line && c.code === r.text) ? "  ◆" : ""}
          </Text>
        );
      })}
      {diff.truncated && <Text color={theme().warn}>The diff is too large to show in full.</Text>}
      {draft !== undefined
        ? <Text color={theme().select}>Comment: {draft}<Text inverse> </Text></Text>
        : <Text dimColor>↑/↓ line · space page · n/p file · c comment · q close{comments.length ? ` and add ${comments.length} comment${comments.length > 1 ? "s" : ""} to your message` : ""}</Text>}
    </Box>
  );
}

export function commentsToPrompt(comments: ReviewComment[]): string {
  return ["Review comments:", ...comments.map((c) => `- ${c.file}${c.line ? `:${c.line}` : ""}: ${c.text}\n  \`${c.code.replace(/`/g, "'").trim().slice(0, 160)}\``)].join("\n");
}
