/** Hand-rolled argv parser. No dependencies. */

export interface ParsedArgs {
  /** Positional arguments (after flags removed). */
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
  /** Everything after a literal `--`. */
  rest: string[];
}

/** Flags that take a value. Everything else is boolean. */
const VALUE_FLAGS = new Set(["agent", "model", "resume", "session", "search", "command", "args", "name"]);
const SHORT: Record<string, string> = { c: "continue", h: "help", v: "version", a: "agent", m: "model", s: "session" };

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { positionals: [], flags: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { out.rest = argv.slice(i + 1); break; }
    let name: string | undefined;
    let inline: string | undefined;
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      inline = eq > 0 ? a.slice(eq + 1) : undefined;
    } else if (/^-[a-zA-Z]$/.test(a)) {
      name = SHORT[a.slice(1)] ?? a.slice(1);
    }
    if (name === undefined) { out.positionals.push(a); continue; }
    if (name === "args") {
      // `--args` consumes every following non-flag token (or a single =value).
      const vals: string[] = inline !== undefined ? [inline] : [];
      while (inline === undefined && i + 1 < argv.length && !(argv[i + 1]!.startsWith("--") && argv[i + 1] !== "--")) {
        if (argv[i + 1] === "--") break;
        vals.push(argv[++i]!);
      }
      out.flags.args = vals;
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new Error(`Flag --${name} needs a value`);
      out.flags[name] = v;
    } else {
      out.flags[name] = inline === undefined ? true : inline !== "false";
    }
  }
  return out;
}

export const flagStr = (a: ParsedArgs, n: string): string | undefined => {
  const v = a.flags[n];
  return typeof v === "string" ? v : undefined;
};
export const flagBool = (a: ParsedArgs, n: string): boolean => a.flags[n] === true;
