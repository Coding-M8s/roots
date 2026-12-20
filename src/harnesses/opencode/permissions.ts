/**
 * Make OpenCode ask. OpenCode allows every tool by default, so without this a session at `ask` would
 * change files and run commands with no question. Roots reads each agent's effective rules from
 * `opencode debug agents`, turns every `allow` into `ask` except for tools that only read, and passes the
 * result through OPENCODE_CONFIG_CONTENT. `deny` and `ask` rules, and their order, stay as the user set them.
 *
 * - Rules go on each agent: a project file can undo a top-level rule with a rule on an agent.
 * - Project settings are switched off, so a repository cannot add an agent of its own. AGENTS.md still loads.
 */
export interface OpencodeRule { action: string; resource: string; effect: "allow" | "ask" | "deny" }
export interface OpencodeAgentRules { id: string; permissions: OpencodeRule[] }

/** Tools that change nothing and send nothing out. `subagent` only starts an agent that has its own rules. */
const READ_ONLY = ["read", "glob", "grep", "skill", "question", "subagent"];
/** OpenCode's own guard for files that usually hold secrets, repeated after `read: allow`. */
const ENV_FILES: OpencodeRule[] = [
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
];

export function askRules(rules: OpencodeRule[]): OpencodeRule[] {
  return rules.flatMap((r): OpencodeRule[] => {
    if (r.effect !== "allow" || READ_ONLY.includes(r.action)) return [r];
    const ask: OpencodeRule = { ...r, effect: "ask" };
    if (r.action !== "*") return [ask];
    return [ask, ...READ_ONLY.map((action): OpencodeRule => ({ action, resource: r.resource, effect: "allow" })), ...ENV_FILES];
  });
}

/** The first rule that still lets a tool act without a question, or undefined. A later rule for the same tool and resource replaces an earlier one. */
export function stillAllowed(agents: OpencodeAgentRules[]): string | undefined {
  for (const a of agents) {
    const left = a.permissions.find((r, i) => r.effect === "allow" && !READ_ONLY.includes(r.action)
      && !a.permissions.slice(i + 1).some((x) => (x.action === "*" || x.action === r.action) && (x.resource === "*" || x.resource === r.resource)));
    if (left) return `${a.id}: ${left.action}`;
  }
  return undefined;
}

export function parseAgents(out: string): OpencodeAgentRules[] {
  const list: unknown = JSON.parse(out);
  if (!Array.isArray(list) || !list.length) throw new Error("no agents listed");
  return list.map((a) => {
    if (typeof a?.id !== "string" || !Array.isArray(a.permissions)) throw new Error("unexpected agent list");
    return { id: a.id, permissions: a.permissions.map(({ action, resource, effect }: OpencodeRule) => ({ action, resource, effect })) };
  });
}

const PROJECT_OFF = { OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1" };

/**
 * Environment that makes OpenCode ask. `list` runs `opencode debug agents` with an environment overlay.
 * Throws (so no session starts) when the rules cannot be read or do not take effect.
 */
export async function askEnv(list: (env: Record<string, string>) => Promise<string>, userContent?: string): Promise<Record<string, string>> {
  const refuse = (why: string) => new Error(`Roots cannot make this OpenCode version ask before it acts (${why}), so it does not start it. Update OpenCode and try again.`);
  const read = async (env: Record<string, string>) => {
    try { return parseAgents(await list(env)); } catch (e) { throw refuse(e instanceof Error ? e.message : String(e)); }
  };
  let base: Record<string, any> = {};
  if (userContent?.trim()) {
    try { base = JSON.parse(userContent); } catch { throw new Error("OPENCODE_CONFIG_CONTENT is not plain JSON, so Roots cannot add its permission rules to it."); }
  }
  const agents = { ...(base.agents ?? {}) };
  for (const a of await read(PROJECT_OFF)) agents[a.id] = { ...agents[a.id], permissions: askRules(a.permissions) };
  const env = { ...PROJECT_OFF, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, agents }) };
  const left = stillAllowed(await read(env));
  if (left) throw refuse(`still allowed for ${left}`);
  return env;
}
