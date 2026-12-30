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
  { name: "short-text", args: "[agent model|off]", description: "Choose an agent for titles and Git drafts" },
  { name: "keys", args: "[shortcut key]", description: "See keys or change a prompt shortcut" },
  { name: "agent", args: "[id]", description: "Switch agent (picker if no id)" },
  { name: "agents", description: "List agents, auth and billing status" },
  { name: "login", description: "Sign in to an agent, and see who each agent is signed in as" },
  { name: "model", args: "[id]", description: "Pick a model from every agent's list, or set one by id" },
  { name: "models", description: "Pick a model of the current agent" },
  { name: "plan", args: "[prompt]", description: "Draft a read-only plan, then review or accept it" },
  { name: "effort", args: "[level]", description: "Pick an effort level, or use default to reset" },
  { name: "notify", args: "[on|off|bell]", description: "Set turn notifications or check the current setting" },
  { name: "access", args: "[level]", description: "What the agent may do without asking: ask, edits, auto, full" },

  { name: "new", description: "Start a new session (a working one continues in the background)" },
  { name: "worktree", args: "[name]", description: "New session in its own Git worktree and branch" },
  { name: "sessions", args: "[search]", description: "Open, list or search sessions" },
  { name: "open", args: "[id]", description: "Open a session" },
  { name: "resume", args: "[id]", description: "Same as /open" },
  { name: "fork", args: "[title]", description: "Copy this session and continue in the copy" },
  { name: "side", args: "[question]", description: "Ask something on the side without changing this session" },
  { name: "back", description: "From a side session: return to the main one" },
  { name: "bring", description: "Return to the main session with the last answer" },
  { name: "compare", args: "<agents> <prompt>", argRequired: true, description: "Give the same task to several agents, each in a worktree" },
  { name: "rename", args: "<title>", argRequired: true, description: "Rename this session" },
  { name: "pin", args: "[id]", description: "Keep a session at the top of the list (again to undo)" },
  { name: "done", args: "[id]", description: "Mark a session as done (again to undo)" },
  { name: "sleep", args: "<time>", argRequired: true, description: "Hide this session for a while, e.g. 3h" },
  { name: "archive", args: "[id]", description: "Put a session away" },
  { name: "unarchive", args: "[id]", description: "Bring an archived session back" },
  { name: "delete", args: "[id]", description: "Delete a session" },
  { name: "export", args: "[file]", description: "Save this session as Markdown" },

  { name: "queue", args: "[go|edit|drop]", description: "Messages waiting for the agent" },
  { name: "steer", args: "<message>", argRequired: true, description: "Tell the agent something while it works" },
  { name: "goal", args: "[text|stop]", description: "Keep the agent working until something is true" },
  { name: "rewind", description: "Go back to an earlier message, with or without files" },
  { name: "undo-files", description: "Undo the file change of the last /rewind" },
  { name: "compact", description: "Shorten the agent's context" },
  { name: "fresh", description: "Start without the old context, in the same session" },
  { name: "attach", args: "<file>", argRequired: true, description: "Attach a file or image" },
  { name: "paste", description: "Attach the image on the clipboard" },
  { name: "copy", description: "Copy the last reply" },
  { name: "skills", description: "Commands and skills of this agent" },
  { name: "reconnect", description: "Reload the agent's skills and MCP servers" },

  { name: "diff", args: "[turn|branch|commit]", description: "Show changes and comment on lines" },
  { name: "log", description: "Last commits" },
  { name: "commit", args: "[message]", description: "Commit all changes" },
  { name: "push", description: "Push this branch" },
  { name: "pr", args: "[create|view|watch|…]", description: "Pull request for this branch" },
  { name: "issue", args: "[number|search]", description: "Start work on an issue" },
  { name: "run", args: "[name]", description: "Run a command from roots.json" },

  { name: "schedule", args: "[add|now|off|…]", description: "Prompts that run by themselves" },
  { name: "usage", args: "[7d] [agent|project|day]", description: "Tokens and cost" },
  { name: "limits", description: "Plan limits the agents reported" },
  { name: "mcp", description: "MCP servers shared with every agent" },
  { name: "tools", args: "[all|failed|none]", description: "Choose which tool calls to show" },
  { name: "status", description: "Session, agent, model, billing and auth" },
  { name: "auth", args: "[agent]", description: "Auth methods, compliance and billing mode" },
  { name: "theme", args: "[dark|light|none]", description: "Colors: dark, light, or none (also set by NO_COLOR)" },
  { name: "host", args: "[<server> github|gitlab|-]", description: "Say which kind a self-hosted Git server is" },
  { name: "config", description: "Data dir, database and agent instances" },
  { name: "permissions", description: "How permissions are handled" },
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
