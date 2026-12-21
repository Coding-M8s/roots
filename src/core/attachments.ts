import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Attachment } from "./types.ts";

const MAX_IMAGE = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 50;

export const PASTE_ATTACHMENT_BYTES = 32 * 1024;
export interface PasteAttachment extends Attachment {
  pasteBytes: number;
}

/** Save the original paste as a private file. The attachment path can survive a queued turn or restart. */
export function attachPaste(text: string, dataDir: string): PasteAttachment | undefined {
  const pasteBytes = Buffer.byteLength(text, "utf8");
  if (pasteBytes < PASTE_ATTACHMENT_BYTES) return undefined;
  const dir = join(dataDir, "attachments");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `paste-${crypto.randomUUID()}.txt`);
  const fd = openSync(path, "wx", 0o600);
  try {
    try { writeFileSync(fd, text, "utf8"); }
    finally { closeSync(fd); }
  } catch (e) {
    try { rmSync(path, { force: true }); } catch { /* report the write failure */ }
    throw e;
  }
  return { path, kind: "file", pasteBytes };
}

export function discardPaste(attachment: PasteAttachment, inline: boolean): string | undefined {
  let text: string | undefined;
  if (inline) {
    const fd = openSync(attachment.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error("The pasted attachment is no longer a private file.");
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }
  rmSync(attachment.path, { force: true });
  return text;
}

/** Image type from the first bytes: a wrong file extension must not reach the agent as an image. */
function sniffImage(path: string): string | undefined {
  const b = new Uint8Array(12);
  const fd = openSync(path, "r");
  try { readSync(fd, b, 0, 12, 0); } finally { closeSync(fd); }
  const ascii = String.fromCharCode(...b);
  if (ascii.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (ascii.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (ascii.startsWith("GIF8")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8) === "WEBP") return "image/webp";
  return undefined;
}

/** Check one path. Throws a message for the user when it cannot be attached. */
export function attach(path: string, cwd: string): Attachment {
  const full = resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
  let st;
  try { st = statSync(full); } catch { throw new Error(`File not found: ${path}`); }
  if (st.isDirectory()) return { path: full, kind: "file" };
  if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
  const mimeType = sniffImage(full);
  if (!mimeType) return { path: full, kind: "file" };
  if (st.size > MAX_IMAGE) throw new Error(`Image is larger than 10 MB: ${path}`);
  return { path: full, kind: "image", mimeType };
}

const MENTION = /(^|\s)@(?:"([^"\n]+)"|([^\s"]+))/g;
/** Files named with @path in a prompt. Text that names no existing file is left alone (e.g. "@types/node"). */
export function mentionedFiles(prompt: string, cwd: string): Attachment[] {
  const out = new Map<string, Attachment>();
  for (const m of prompt.matchAll(MENTION)) {
    for (const p of m[2] ? [m[2]] : [m[3]!, m[3]!.replace(/[.,;:!?)\]]+$/, "")]) {
      try { const a = attach(p, cwd); out.set(a.path, a); break; } catch { /* not a file */ }
    }
  }
  return [...out.values()].slice(0, MAX_ATTACHMENTS);
}

/** A dropped or pasted path to an image, as terminals insert it (quoted, escaped or file://). */
export function droppedImage(text: string): Attachment | undefined {
  let p = text.trim();
  if (!p || p.includes("\n") || p.length > 4096) return undefined;
  p = p.replace(/^'(.*)'$|^"(.*)"$/, (_m, a, b) => a ?? b);
  if (p.startsWith("file://")) { try { p = decodeURIComponent(new URL(p).pathname); } catch { return undefined; } } else p = p.replace(/\\(.)/g, "$1");
  if (!isAbsolute(p)) return undefined;
  try { const a = attach(p, "/"); return a.kind === "image" ? a : undefined; } catch { return undefined; }
}

const CLIPBOARD: string[][] = process.platform === "darwin"
  ? [["pngpaste", "-"]]
  : [["wl-paste", "--type", "image/png"], ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"]];

/** Save the image on the clipboard to a file. Undefined when there is none or no clipboard tool. */
export async function clipboardImage(dataDir: string): Promise<Attachment | undefined> {
  for (const cmd of CLIPBOARD) {
    if (!Bun.which(cmd[0]!)) continue;
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 5000 });
    const bytes = await new Response(p.stdout).arrayBuffer();
    if ((await p.exited) !== 0 || !bytes.byteLength) continue;
    const dir = join(dataDir, "attachments");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${crypto.randomUUID()}.png`);
    await Bun.write(path, bytes, { mode: 0o600 });
    const a = attach(path, dir);
    if (a.kind === "image") return a;
  }
  return undefined;
}
