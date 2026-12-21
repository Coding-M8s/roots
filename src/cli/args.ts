/** Hand-rolled argv parser. No dependencies. */

export interface ParsedArgs {
  /** Positional arguments (after flags removed). */
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
  /** Everything after a literal `--`. */
  rest: string[];
}

/** Flags that take a value. Everything else is boolean. */
const VALUE_FLAGS = new Set(["agent", "model", "effort", "resume", "session", "search", "command", "args", "name", "access", "by", "project", "url", "output", "base"]);
/** Flags that may be given more than once; always a list. */
const LIST_FLAGS = new Set(["env", "header", "attach"]);
const flagName = (t: string) => t.slice(2).split("=", 1)[0]!;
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
      // `--args` takes every token up to the next flag of ours; other flags belong to the program being set up.
      const vals: string[] = inline !== undefined ? [inline] : [];
      const ours = (t: string) => t === "--" || (t.startsWith("--") && (VALUE_FLAGS.has(flagName(t)) || LIST_FLAGS.has(flagName(t)) || t === "--here"));
      while (inline === undefined && i + 1 < argv.length && !ours(argv[i + 1]!)) vals.push(argv[++i]!);
      out.flags.args = vals;
      continue;
    }
    if (LIST_FLAGS.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new Error(`Flag --${name} needs a value`);
      out.flags[name] = [...((out.flags[name] as string[] | undefined) ?? []), v];
    } else if (VALUE_FLAGS.has(name)) {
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
