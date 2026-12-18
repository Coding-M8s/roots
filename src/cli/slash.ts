export interface SlashCommand {
  name: string;
  /** Argument hint, e.g. "[id]". */
  args?: string;
  /** True if the command is meaningless without an argument. */
  argRequired?: boolean;
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "help", description: "Show commands and keys" },
  { name: "agent", args: "[id]", description: "Switch agent (picker if no id)" },
  { name: "agents", description: "List agents, auth and billing status" },
  { name: "model", args: "[id]", description: "Switch model for the current agent" },
  { name: "models", description: "List models of the current agent" },
  { name: "new", description: "Start a new session" },
  { name: "resume", args: "[id]", description: "Resume a session for this directory" },
  { name: "sessions", args: "[search]", description: "List or search sessions" },
  { name: "status", description: "Session, agent, model, billing and auth" },
  { name: "auth", args: "[agent]", description: "Auth methods, compliance and billing mode" },
  { name: "config", description: "Data dir, database and agent instances" },
  { name: "permissions", description: "How permissions are handled" },
  { name: "mcp", description: "MCP support per agent" },
  { name: "rename", args: "<title>", argRequired: true, description: "Rename this session" },
  { name: "clear", description: "Clear the screen (keeps the session)" },
  { name: "exit", description: "Quit Roots" },
];

/** Commands whose name matches the typed "/prefix" (prefix matches first, then substring). */
export function filterCommands(input: string): SlashCommand[] {
  if (!input.startsWith("/")) return [];
  const q = input.slice(1).toLowerCase();
  const pre = SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
  const sub = SLASH_COMMANDS.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
  return [...pre, ...sub];
}

export function parseSlash(line: string): { name: string; arg: string } | undefined {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(line.trim());
  return m ? { name: m[1]!.toLowerCase(), arg: (m[2] ?? "").trim() } : undefined;
}
