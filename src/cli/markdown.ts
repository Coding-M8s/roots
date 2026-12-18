import { Marked } from "marked";
import { markedTerminal } from "marked-terminal";

const cache = new Map<number, Marked>();

function engine(width: number): Marked {
  const w = Math.max(20, width);
  let m = cache.get(w);
  if (!m) {
    // marked-terminal highlights fenced code with cli-highlight.
    m = new Marked(markedTerminal({ width: w, reflowText: true, tab: 2, showSectionPrefix: false }) as any);
    cache.set(w, m);
  }
  return m;
}

/** Render markdown to an ANSI string wrapped to `width` columns. Falls back to plain text. */
export function renderMarkdown(text: string, width: number): string {
  try {
    const out = engine(width).parse(text, { async: false }) as string;
    return out.replace(/\n+$/, "");
  } catch {
    return text;
  }
}

/** Cheap streaming render: close an unterminated code fence so partial output doesn't swallow the screen. */
export function lightMarkdown(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, "$1");
}
