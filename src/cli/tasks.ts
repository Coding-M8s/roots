/**
 * `roots mcp-serve`: a small MCP server (stdio) that lets the agent in one session hand work to another agent.
 * Off until the user turns it on (`roots tasks on`). Roots adds it only to main sessions, so a task cannot
 * start further tasks, and a task never gets a higher access level than the session that started it.
 */
import { createInterface } from "node:readline";
import { checkAuthAllowed, unattendedRefusal } from "../core/compliance.ts";
import { ROOTS_SERVER } from "../core/mcp.ts";
import { ACCESS_LEVELS, type AccessLevel, type SharedMcpServer } from "../core/types.ts";
import { redactSecrets } from "../storage/redact.ts";
import { create as createWorktree } from "../core/worktrees.ts";
import { repoRoot } from "../core/git.ts";
import { ConfigService } from "../config/config.ts";
import { openDb } from "../storage/db.ts";
import { makeRepos } from "../storage/repositories.ts";
import pkg from "../../package.json";

const MAX_RUNNING = 4;
const MAX_WAIT_S = 45; // below the tool timeout of common agents
const MAX_REPLY = 24_000;

/** How to start this same Roots again: the compiled binary, or bun with the entry file. */
export function selfCommand(): string[] {
  return /(^|\/)bun(x|\.exe)?$/.test(process.execPath) ? [process.execPath, Bun.main] : [process.execPath];
}

/** The server entry for a session. Agents start MCP servers with a reduced environment, so pass what Roots needs. */
export function tasksServer(sessionId: string, dataDir: string): SharedMcpServer {
  const [command, ...args] = selfCommand();
  const env: Record<string, string> = { ROOTS_DATA_DIR: dataDir };
  for (const k of ["PATH", "HOME", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) if (process.env[k]) env[k] = process.env[k]!;
  return { name: ROOTS_SERVER, command: command!, args: [...args, "mcp-serve", "--session", sessionId], env };
}

const TOOLS = [
  { name: "list_agents", description: "List the coding agents that can take a task.", inputSchema: { type: "object", properties: {} } },
  {
    name: "start_task",
    description: "Give a self-contained task to another coding agent. It does not see this conversation. Returns a task id at once; use check_task to get the result.",
    inputSchema: {
      type: "object", required: ["agent", "prompt"],
      properties: {
        agent: { type: "string", description: "Agent id from list_agents" },
        prompt: { type: "string", description: "Everything the agent needs to know" },
        model: { type: "string" },
        separate_folder: { type: "boolean", description: "Work in a new Git worktree, so its edits do not touch your files. Default: true in a Git repository." },
      },
    },
  },
  {
    name: "check_task",
    description: `Get the state and reply of a task. Waits up to wait_seconds (${MAX_WAIT_S} at most) for it to finish.`,
    inputSchema: { type: "object", required: ["task"], properties: { task: { type: "string" }, wait_seconds: { type: "number" } } },
  },
  { name: "stop_task", description: "Stop a running task.", inputSchema: { type: "object", required: ["task"], properties: { task: { type: "string" } } } },
];

export async function serveTasks(parentId: string, dataDir: string, dbPath: string, io: { input: NodeJS.ReadableStream; write: (line: string) => void } = { input: process.stdin, write: (l) => { process.stdout.write(l + "\n"); } }): Promise<void> {
  const db = openDb(dbPath);
  const repos = makeRepos(db);
  const running = new Map<string, { proc: Bun.Subprocess; done: Promise<number> }>();
  const codes = new Map<string, number>();

  const call = async (name: string, a: Record<string, unknown>): Promise<string> => {
    const parent = repos.sessions.get(parentId);
    if (!parent) throw new Error("The session that owns this server no longer exists.");
    const config = new ConfigService(repos.instances, repos.prefs); // read fresh: logins and agents can change
    if (name === "list_agents") {
      const l = config.listInstances().filter((i) => i.enabled !== false && checkAuthAllowed(i).allowed && !unattendedRefusal(i));
      return l.map((i) => `${i.id} - ${i.displayName}${config.lastModelByInstance[i.id] ? ` (model ${config.lastModelByInstance[i.id]})` : ""}`).join("\n") || "No agent is ready.";
    }
    if (name === "start_task") {
      const prompt = typeof a.prompt === "string" ? a.prompt.trim() : "";
      const inst = config.getInstance(String(a.agent));
      if (!prompt) throw new Error("prompt is empty.");
      if (!inst || inst.enabled === false) throw new Error(`Unknown agent "${String(a.agent)}". Call list_agents.`);
      const gate = checkAuthAllowed(inst);
      const no = gate.allowed ? unattendedRefusal(inst) : gate.reason;
      if (no) throw new Error(no);
      if (running.size >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} tasks already run. Wait for one to finish.`);
      // A task runs with nobody watching: it never gets more than "edits".
      const inherited = (ACCESS_LEVELS as readonly string[]).includes(parent.access) ? (parent.access as AccessLevel) : "ask";
      const access: AccessLevel = inherited === "ask" ? "ask" : "edits";
      const home = parent.homePath ?? parent.projectPath;
      const inRepo = !!(await repoRoot(parent.projectPath));
      const wt = a.separate_folder === false || !inRepo ? undefined : await createWorktree({ repo: parent.projectPath, dataDir, name: prompt.slice(0, 40) });
      const row = repos.sessions.create(wt?.path ?? parent.projectPath, `Task: ${redactSecrets(prompt).replace(/\s+/g, " ").slice(0, 60)}`, inst.id, typeof a.model === "string" ? a.model : config.lastModelByInstance[inst.id], {
        homePath: wt ? home : parent.homePath ?? undefined, branch: wt?.branch, baseRef: wt?.baseRef, access, kind: "task", parentId,
      });
      const proc = Bun.spawn([...selfCommand(), "run", "--session", row.id, "--quiet"], { stdin: new TextEncoder().encode(prompt), stdout: "ignore", stderr: "ignore", cwd: row.projectPath, env: { ...process.env, ROOTS_DATA_DIR: dataDir } });
      running.set(row.id, { proc, done: proc.exited.then((c) => { codes.set(row.id, c); running.delete(row.id); return c; }) });
      return [`Task ${row.id} started with ${inst.displayName}.`, wt ? `It works in ${wt.path} on branch ${wt.branch}.` : "It works in your folder: do not edit the same files.", access === "ask" ? "It can only read: this session asks before each change, and nobody can answer for a task." : ""].filter(Boolean).join(" ");
    }
    const row = repos.sessions.get(String(a.task));
    if (!row || row.parentId !== parentId || row.kind !== "task") throw new Error("Unknown task.");
    const live = running.get(row.id);
    if (name === "stop_task") {
      if (!live) return "The task is not running.";
      live.proc.kill("SIGTERM");
      await Promise.race([live.done, Bun.sleep(15_000)]);
      return "Stopped.";
    }
    if (name === "check_task") {
      const wait = Math.min(MAX_WAIT_S, Math.max(0, Number(a.wait_seconds ?? 30) || 0));
      if (live && wait) await Promise.race([live.done, Bun.sleep(wait * 1000)]);
      if (running.has(row.id)) return "Still working. Call check_task again.";
      const last = repos.messages.listBySession(row.id).reverse();
      const reply = last.find((m) => m.role === "assistant");
      const blocked = last.find((m) => m.role === "system" && m.content.startsWith("blocked:"));
      const ok = reply?.status === "complete";
      const text = reply?.content.trim() ?? "";
      return [
        ok ? "Finished." : `Did not finish${codes.has(row.id) ? ` (exit code ${codes.get(row.id)})` : ""}. ${blocked?.content ?? ""}`.trim(),
        row.branch ? `Changes are in ${row.projectPath} on branch ${row.branch}, not committed unless the reply says so.` : "",
        text ? `Reply:\n${text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY)}\n(cut)` : text}` : "No reply.",
      ].filter(Boolean).join("\n");
    }
    throw new Error(`Unknown tool "${name}".`);
  };

  const pending = new Set<Promise<void>>();
  const handle = async (line: string) => {
    let m: { id?: string | number; method?: string; params?: any };
    try { m = JSON.parse(line); } catch { return; }
    if (m.id === undefined || !m.method) return; // notifications need no answer
    const reply = (body: object) => io.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }));
    if (m.method === "initialize") return reply({ result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: ROOTS_SERVER, version: pkg.version } } });
    if (m.method === "ping") return reply({ result: {} });
    if (m.method === "tools/list") return reply({ result: { tools: TOOLS } });
    if (m.method !== "tools/call") return reply({ error: { code: -32601, message: `Unknown method ${m.method}` } });
    try { reply({ result: { content: [{ type: "text", text: await call(String(m.params?.name), m.params?.arguments ?? {}) }] } }); }
    catch (e) { reply({ result: { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] } }); }
  };
  try {
    for await (const line of createInterface({ input: io.input })) {
      const p = handle(line).finally(() => pending.delete(p));
      pending.add(p);
    }
    await Promise.allSettled(pending);
  } finally {
    // The session is gone: nobody can read the results or stop these.
    for (const r of running.values()) r.proc.kill("SIGTERM");
    await Promise.race([Promise.allSettled([...running.values()].map((r) => r.done)), Bun.sleep(5000)]);
    db.sqlite.close();
  }
}
