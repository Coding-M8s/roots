/**
 * Roots branding.
 *
 * IMPORTANT: the Unicode art below is a FALLBACK, NOT the approved Roots
 * artwork. The approved PNGs (assets/branding/roots-startup.png and
 * assets/branding/roots-readme.png) were not available when this UI was
 * built; see assets/branding/README.md. When roots-startup.png exists and the
 * terminal supports the kitty graphics protocol or iTerm2 inline images, it is
 * printed inline once at startup instead.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const COLORS = {
  leaf: "#4E9F3D",
  deep: "#1E5128",
  accent: "#A7C957",
  bark: "#8B5E3C",
} as const;

export const STARTUP_PNG = join(import.meta.dir, "..", "..", "assets", "branding", "roots-startup.png");

export type ImageProtocol = "kitty" | "iterm" | undefined;

export function detectImageProtocol(env: NodeJS.ProcessEnv = process.env): ImageProtocol {
  const term = env.TERM ?? "";
  const prog = env.TERM_PROGRAM ?? "";
  if (term === "xterm-kitty" || /^(ghostty|wezterm)$/i.test(prog)) return "kitty";
  if (prog === "iTerm.app") return "iterm";
  return undefined;
}

function pngWidthHeight(buf: Buffer): { w: number; h: number } | undefined {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/** Build inline image escape sequences (kitty chunked / iTerm2). Exported for tests. */
export function imageEscape(proto: "kitty" | "iterm", png: Buffer, cols = 24): string {
  const b64 = png.toString("base64");
  if (proto === "iterm") {
    return `\x1b]1337;File=inline=1;width=${cols};preserveAspectRatio=1;size=${png.length}:${b64}\x07\n`;
  }
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += 4096) chunks.push(b64.slice(i, i + 4096));
  return (
    chunks
      .map((c, i) => {
        const more = i < chunks.length - 1 ? 1 : 0;
        const head = i === 0 ? `a=T,f=100,c=${cols},q=2,m=${more}` : `m=${more}`;
        return `\x1b_G${head};${c}\x1b\\`;
      })
      .join("") + "\n"
  );
}

/**
 * Print the approved startup PNG inline if possible. Returns true when printed.
 * Must run before Ink renders.
 */
export function printStartupImage(out: NodeJS.WriteStream = process.stdout, env: NodeJS.ProcessEnv = process.env, path = STARTUP_PNG): boolean {
  if (!out.isTTY || !existsSync(path)) return false;
  const proto = detectImageProtocol(env);
  if (!proto) return false;
  try {
    const png = readFileSync(path);
    if (!pngWidthHeight(png)) return false;
    out.write(imageEscape(proto, png, 24));
    return true;
  } catch {
    return false;
  }
}

/** Compact fallback: a small tree above a more prominent exposed root system. 6 lines, 13 columns. */
export const FALLBACK_ART: { text: string; color: string }[] = [
  { text: "   \u2584\u259f\u2588\u2588\u2599\u2584   ", color: COLORS.accent },
  { text: "    \u2580\u2588\u2588\u2580    ", color: COLORS.leaf },
  { text: "     \u2551\u2551     ", color: COLORS.bark },
  { text: "  \u2572_ \u2551\u2551 _\u2571  ", color: COLORS.bark },
  { text: " \u2572\u2572 \u2572\u256b\u256b\u2571 \u2571\u2571 ", color: COLORS.leaf },
  { text: "  \u2572\u2572_\u2572\u2571_\u2571\u2571  ", color: COLORS.deep },
];
