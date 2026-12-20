/**
 * All colors of the terminal UI, by meaning. Components ask `theme()`; nothing else names a color.
 * `none` has no colors at all (bold, dim and inverse stay). A non-empty NO_COLOR forces `none`.
 */
export const THEME_NAMES = ["dark", "light", "none"] as const;
export type ThemeName = (typeof THEME_NAMES)[number];

export interface Palette {
  /** Brand: bullets, wordmark, selected row. */
  leaf: string | undefined;
  deep: string | undefined;
  /** Titles, paths, file headers. */
  accent: string | undefined;
  bark: string | undefined;
  /** The highlighted choice in a prompt. */
  select: string | undefined;
  error: string | undefined;
  warn: string | undefined;
  add: string | undefined;
  del: string | undefined;
  hunk: string | undefined;
  border: string | undefined;
}

const dark: Palette = {
  leaf: "#4E9F3D", deep: "#1E5128", accent: "#A7C957", bark: "#8B5E3C",
  select: "cyan", error: "red", warn: "yellow", add: "green", del: "red", hunk: "cyan", border: "gray",
};
/** Dark enough on white: no yellow, no pale greens. */
const light: Palette = {
  leaf: "#2E7D32", deep: "#1B4D20", accent: "#1B5E20", bark: "#6D4A2B",
  select: "#0B5CAD", error: "#B00020", warn: "#B45309", add: "#1B7F2A", del: "#B00020", hunk: "#0B5CAD", border: "#6B6B6B",
};
const none: Palette = { leaf: undefined, deep: undefined, accent: undefined, bark: undefined, select: undefined, error: undefined, warn: undefined, add: undefined, del: undefined, hunk: undefined, border: undefined };

const PALETTES: Record<ThemeName, Palette> = { dark, light, none };

let chosen: ThemeName = "dark";

/** Throws a clear error for an unknown name. */
export function parseTheme(name: string): ThemeName {
  const n = name.trim().toLowerCase();
  if ((THEME_NAMES as readonly string[]).includes(n)) return n as ThemeName;
  throw new Error(`Unknown theme "${name}". Use ${THEME_NAMES.join(", ")}.`);
}

/** The saved choice; a stored name that is not valid counts as dark. */
export function setTheme(name: string | undefined) {
  try { chosen = name ? parseTheme(name) : "dark"; } catch { chosen = "dark"; }
}

export const noColor = (env: NodeJS.ProcessEnv = process.env) => (env.NO_COLOR ?? "") !== "";
/** The theme in use: NO_COLOR wins over the saved choice. */
export const themeName = (): ThemeName => (noColor() ? "none" : chosen);
export const savedTheme = (): ThemeName => chosen;
export const theme = (): Palette => PALETTES[themeName()];

// SGR: color codes are 30-37, 38, 39, 40-47, 48, 49, 90-97, 100-107. Everything else (bold, dim, italic, underline, inverse) is kept.
const SGR = /\x1b\[([0-9;:]*)m/g;
const isColorCode = (n: number) => (n >= 30 && n <= 39) || (n >= 40 && n <= 49) || (n >= 90 && n <= 97) || (n >= 100 && n <= 107);

/** Split SGR params into whole codes; 38/48 take their arguments with them (5;n or 2;r;g;b). */
function codes(params: string): string[][] {
  const p = params.split(/[;:]/);
  const out: string[][] = [];
  for (let i = 0; i < p.length; i++) {
    const n = Number(p[i] || 0);
    if ((n === 38 || n === 48) && p[i + 1] === "5") { out.push(p.slice(i, i + 3)); i += 2; }
    else if ((n === 38 || n === 48) && p[i + 1] === "2") { out.push(p.slice(i, i + 5)); i += 4; }
    else out.push([p[i] ?? "0"]);
  }
  return out;
}

/** Light: replace colors that are hard to read on white (yellow, cyan, white, bright colors). */
const LIGHT_FG: Record<number, string> = { 33: "38;5;130", 93: "38;5;130", 36: "38;5;24", 96: "38;5;24", 37: "90", 97: "90", 32: "38;5;28", 92: "38;5;28", 35: "38;5;90", 95: "38;5;90", 34: "38;5;19", 94: "38;5;19", 31: "38;5;124", 91: "38;5;124" };

/** Adjust colors in text that already has them (markdown, highlighted code) to the theme in use. */
export function recolor(text: string, name: ThemeName = themeName()): string {
  if (name === "dark") return text;
  return text.replace(SGR, (_m, params: string) => {
    const kept: string[] = [];
    for (const c of codes(params)) {
      const n = Number(c[0] || 0);
      if (name === "none") { if (!isColorCode(n)) kept.push(c.join(";")); }
      else kept.push(LIGHT_FG[n] ?? c.join(";"));
    }
    return kept.length ? `\x1b[${kept.join(";")}m` : "";
  });
}

/** Environment for commands the user runs: with no colors, ask them not to print any either. */
export function commandEnv(): NodeJS.ProcessEnv {
  if (themeName() !== "none") return process.env;
  const { FORCE_COLOR: _f, CLICOLOR_FORCE: _c, ...rest } = process.env;
  return { ...rest, NO_COLOR: rest.NO_COLOR || "1" };
}
