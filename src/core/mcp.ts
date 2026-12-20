/**
 * MCP servers the user shares with every agent. Roots stores names and references only: a secret is written
 * as ${NAME} and read from the OS keychain (or the environment) when a session starts.
 */
import type { PrefsRepo } from "../storage/repositories.ts";
import { SECRET_VALUE } from "../storage/redact.ts";
import type { SharedMcpServer } from "./types.ts";

export interface McpEntry {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  /** Pairs, not an object: the store refuses objects with secret-looking keys, and these hold only references. */
  vars: [name: string, value: string][];
  enabled: boolean;
  /** Only for sessions of this project; absent means everywhere. */
  project?: string;
}

const KEY = "mcpServers";
const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SECRET_NAME = /(key|token|secret|password|passwd|authorization|credential)/i;
/** Reserved for the server Roots itself adds (see tasks.ts). */
export const ROOTS_SERVER = "roots";

/** "KEY=value" -> pair. "KEY" alone means KEY=${KEY}. Refuses a literal that looks like a credential. */
export function parseVar(text: string): [string, string] {
  const i = text.indexOf("=");
  const name = (i < 0 ? text : text.slice(0, i)).trim();
  if (!name) throw new Error(`"${text}" has no name. Use NAME or NAME=value.`);
  const value = i < 0 ? `\${${name}}` : text.slice(i + 1);
  REF.lastIndex = 0;
  const literal = value.replace(REF, "").replace(/^(Bearer|Basic|token)\s*$/i, "").trim();
  if (literal && (SECRET_NAME.test(name) || SECRET_VALUE.test(value))) {
    throw new Error(`${name} looks like a secret. Store it with: roots mcp set-secret ${name.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}   then use '${name}=\${...}'.`);
  }
  return [name, value];
}

export class McpStore {
  constructor(private prefs: PrefsRepo) {}
  list(): McpEntry[] { return this.prefs.get<McpEntry[]>(KEY) ?? []; }
  private save(l: McpEntry[]) { this.prefs.set(KEY, l); }

  add(e: McpEntry): void {
    if (!NAME.test(e.name)) throw new Error("A server name starts with a lowercase letter and has only a-z, 0-9, - and _ (48 characters at most).");
    if (e.name === ROOTS_SERVER) throw new Error(`The name "${ROOTS_SERVER}" is taken by Roots.`);
    if (!!e.command === !!e.url) throw new Error("Give either a command or a URL.");
    if (e.url) {
      let u: URL;
      try { u = new URL(e.url); } catch { throw new Error(`"${e.url}" is not a URL.`); }
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("Use an https URL (http works only for this computer).");
      if (u.username || u.password) throw new Error("Do not put a login in the URL. Use --header.");
    }
    for (const a of [...(e.args ?? []), e.url ?? ""]) if (SECRET_VALUE.test(a)) throw new Error("An argument looks like a secret. Pass it with --env NAME instead.");
    this.save([...this.list().filter((x) => !(x.name === e.name && x.project === e.project)), e]);
  }
  remove(name: string, project?: string): boolean {
    const l = this.list();
    const next = l.filter((x) => !(x.name === name && x.project === project));
    if (next.length === l.length) return false;
    this.save(next);
    return true;
  }
  setEnabled(name: string, enabled: boolean, project?: string): boolean {
    const l = this.list();
    const hit = l.find((x) => x.name === name && x.project === project);
    if (!hit) return false;
    this.save(l.map((x) => (x === hit ? { ...x, enabled } : x)));
    return true;
  }
  /** Servers for one project: its own entry replaces a shared one with the same name, also when it is off. */
  forProject(project: string): McpEntry[] {
    const m = new Map<string, McpEntry>();
    for (const e of this.list()) if (!e.project) m.set(e.name, e);
    for (const e of this.list()) if (e.project === project) m.set(e.name, e);
    return [...m.values()].filter((e) => e.enabled);
  }
}

/** Fill in references. A server with a missing value is left out and named in `problems` (never the value). */
export async function resolveMcp(entries: McpEntry[], getSecret: (name: string) => Promise<string | undefined>): Promise<{ servers: SharedMcpServer[]; problems: string[] }> {
  const servers: SharedMcpServer[] = [];
  const problems: string[] = [];
  for (const e of entries) {
    const missing = new Set<string>();
    const fill = async (v: string) => {
      const names = [...v.matchAll(REF)].map((m) => m[1]!);
      const vals = new Map<string, string>();
      for (const n of names) { const x = await getSecret(n); if (x === undefined) missing.add(n); else vals.set(n, x); }
      return v.replace(REF, (_m, n: string) => vals.get(n) ?? "");
    };
    const vars: Record<string, string> = {};
    for (const [k, v] of e.vars) vars[k] = await fill(v);
    if (missing.size) { problems.push(`${e.name} was left out because ${[...missing].join(", ")} is not set (roots mcp set-secret ${[...missing][0]})`); continue; }
    servers.push(e.command ? { name: e.name, command: e.command, args: e.args ?? [], env: vars } : { name: e.name, url: e.url!, headers: vars });
  }
  return { servers, problems };
}
