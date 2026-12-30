/** Shell commands for shared tools: usage, MCP servers, tasks between agents, schedules, health check. */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkAuthAllowed, unattendedRefusal } from "../core/compliance.ts";
import { git, repoRoot } from "../core/git.ts";
import { McpStore, parseVar, type McpEntry } from "../core/mcp.ts";
import { SessionPool } from "../core/pool.ts";
import { describeRule, nextRun, parseRule } from "../core/schedule.ts";
import { ACCESS_LEVELS } from "../core/types.ts";
import type { UsageGroup } from "../core/usage.ts";
import { openDb } from "../storage/db.ts";
import { flagBool, flagStr, type ParsedArgs } from "./args.ts";
import { Automation } from "./automation.ts";
import { EXIT, err, out, readSecretValue, withRuntime } from "./commands.ts";
import { table } from "./format.ts";
import { editHosts } from "../core/hosting.ts";
import { THEME_NAMES, noColor, parseTheme } from "./theme.ts";
import { createRuntime } from "./runtime.ts";
import { limitsText, schedulesText, usageText } from "./sessionCommands.ts";
import { redactSecrets } from "../storage/redact.ts";
import { serveTasks } from "./tasks.ts";

const fail = (e: unknown) => { err(e instanceof Error ? e.message : String(e)); return EXIT.error; };
const projectOf = async (a: ParsedArgs) => { const p = resolve(flagStr(a, "project") ?? process.cwd()); return (await repoRoot(p).catch(() => undefined)) ?? p; };

export async function cmdUsage(a: ParsedArgs): Promise<number> {
  return withRuntime(async (rt) => {
    const by = flagStr(a, "by") ?? "agent";
    if (!["agent", "project", "day"].includes(by)) return fail("Use --by agent, project or day.");
    try { out(usageText(rt.controller, a.positionals[1] ?? "7d", by as UsageGroup)); } catch (e) { return fail(e); }
    out(`\nPlan limits\n${limitsText(rt.controller)}`);
    return EXIT.ok;
  });
}

const MCP_USAGE = `Usage
  roots mcp [list]
  roots mcp add <name> --command <program> [--env NAME[=value]]... [--here] [--args a b c]
  roots mcp add <name> --url <https url> [--header 'Name=value']... [--here]
  roots mcp remove|on|off <name> [--here]
  roots mcp set-secret <NAME>      store a value in the OS keychain
  roots mcp delete-secret <NAME>
--here: only for the project in this folder. A value can use \${NAME} from the keychain or the environment.`;

export async function cmdMcp(a: ParsedArgs): Promise<number> {
  const [, sub = "list", name] = a.positionals;
  return withRuntime(async (rt) => {
    const store = new McpStore(rt.controller.config.preferences);
    const project = flagBool(a, "here") ? await projectOf(a) : undefined;
    try {
      switch (sub) {
        case "list": {
          const l = store.list();
          out(l.length ? table(["NAME", "STATE", "WHERE", "SERVER", "VALUES"], l.map((e) => [e.name, e.enabled ? "on" : "off", e.project ?? "everywhere", e.url ?? [e.command, ...(e.args ?? [])].join(" "), e.vars.map(([k]) => k).join(", ") || "-"])) : "No shared MCP servers. Agents still load the ones in their own settings.");
          return EXIT.ok;
        }
        case "add": {
          if (!name) { err(MCP_USAGE); return EXIT.error; }
          const url = flagStr(a, "url");
          const command = flagStr(a, "command");
          const vars = ((url ? a.flags.header : a.flags.env) as string[] | undefined ?? []).map(parseVar);
          const entry: McpEntry = { name, vars, enabled: true, ...(url ? { url } : {}), ...(command ? { command, args: [...((a.flags.args as string[] | undefined) ?? []), ...a.rest] } : {}), ...(project ? { project } : {}) };
          store.add(entry);
          out(`Added "${name}"${project ? ` for ${project}` : " for every agent"}. Sessions load it when they connect; in an open one use /reconnect.`);
          if (command) out(`Note: every agent session now starts this program as you: ${[command, ...(entry.args ?? [])].join(" ")}`);
          return EXIT.ok;
        }
        case "remove": case "on": case "off": {
          if (!name) { err(MCP_USAGE); return EXIT.error; }
          const ok = sub === "remove" ? store.remove(name, project) : store.setEnabled(name, sub === "on", project);
          if (!ok) return fail(`No shared server "${name}"${project ? " for this project" : ""}. Add --here for one that belongs to this project.`);
          out(`"${name}" ${sub === "remove" ? "removed" : `is ${sub}`}.`);
          return EXIT.ok;
        }
        case "set-secret": {
          if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { err(MCP_USAGE); return EXIT.error; }
          const v = await readSecretValue(name);
          if (!v) return fail("No value given; nothing stored.");
          await rt.secrets.set(name, v);
          out(`Stored ${name} in the OS keychain.`);
          return EXIT.ok;
        }
        case "delete-secret": {
          if (!name) { err(MCP_USAGE); return EXIT.error; }
          out((await rt.secrets.delete(name)) ? `Deleted ${name}.` : `${name} was not stored.`);
          return EXIT.ok;
        }
        default: err(MCP_USAGE); return EXIT.error;
      }
    } catch (e) { return fail(e); }
  });
}

export async function cmdTasks(a: ParsedArgs): Promise<number> {
  const sub = a.positionals[1];
  return withRuntime(async (rt) => {
    const prefs = rt.controller.config.preferences;
    if (sub === "on" || sub === "off") prefs.set("tasks", sub === "on");
    else if (sub) { err("Usage: roots tasks [on|off]"); return EXIT.error; }
    const on = prefs.get<boolean>("tasks") === true;
    out(`Tasks between agents: ${on ? "on" : "off"}.`);
    if (on) out("An agent can now give work to your other agents. That work uses their plans or API credit. A task gets the access level of the session that started it; with level ask it can only read.");
    return EXIT.ok;
  });
}

export async function cmdHost(a: ParsedArgs): Promise<number> {
  return withRuntime(async (rt) => {
    try { out(editHosts(rt.controller.config.preferences, a.positionals.slice(1))); } catch (e) { return fail(e); }
    return EXIT.ok;
  });
}

export async function cmdTheme(a: ParsedArgs): Promise<number> {
  const sub = a.positionals[1];
  return withRuntime(async (rt) => {
    const prefs = rt.controller.config.preferences;
    try { if (sub) prefs.set("theme", parseTheme(sub)); } catch (e) { return fail(e); }
    out(`Theme: ${prefs.get<string>("theme") ?? "dark"}${noColor() ? " (NO_COLOR is set, so there are no colors)" : ""}. Choose: ${THEME_NAMES.join(", ")}.`);
    return EXIT.ok;
  });
}

const SCHEDULE_USAGE = `Usage
  roots schedule [list]
  roots schedule add "<when>" "<prompt>" [--name n] [--agent id] [--model m] [--access ask|edits|auto|full] [--worktree] [--project dir]
  roots schedule remove|on|off <id or name>
  roots schedule serve [--once]    run due prompts without the Roots window (--once: check once, then exit)
When: "every 30m", "every 2h", "daily 09:00", "weekdays 09:00", "weekly mon 09:00", "once 2026-12-24T09:00"`;

export async function cmdSchedule(a: ParsedArgs): Promise<number> {
  const [, sub = "list", first, ...rest] = a.positionals;
  if (sub === "serve") return serveSchedules(flagBool(a, "once"));
  return withRuntime(async (rt) => {
    const { schedules } = rt.controller.repos;
    const cfg = rt.controller.config;
    try {
      switch (sub) {
        case "list": out(schedulesText(rt.controller)); return EXIT.ok;
        case "add": {
          const prompt = rest.join(" ").trim();
          if (!first || !prompt) { err(SCHEDULE_USAGE); return EXIT.error; }
          const rule = parseRule(first);
          const access = flagStr(a, "access") ?? "ask";
          if (!(ACCESS_LEVELS as readonly string[]).includes(access)) return fail("Access is ask, edits, auto or full.");
          const agent = flagStr(a, "agent") ?? cfg.lastInstanceId;
          if (agent && !cfg.getInstance(agent)) return fail(`Unknown agent "${agent}".`);
          const inst = agent ? cfg.getInstance(agent) : undefined;
          const no = inst && unattendedRefusal(inst);
          if (no) return fail(no);
          const method = inst && checkAuthAllowed(inst).method;
          if (method?.compliance === "unclear") out(`Note: ${method.label} is a login its provider does not clearly permit in other apps. Work that runs by itself can raise the risk to your account.`);
          const row = schedules.create({ name: flagStr(a, "name") ?? redactSecrets(prompt).replace(/\s+/g, " ").slice(0, 40), prompt, rule: first, projectPath: await projectOf(a), instanceId: agent ?? null, modelId: flagStr(a, "model") ?? null, access, useWorktree: flagBool(a, "worktree") ? 1 : 0, nextRunAt: nextRun(rule, Date.now()) });
          out(`Scheduled "${row.name}" ${describeRule(rule)}, access: ${access}.`);
          if (access === "ask") out("With access ask, nobody is there to allow changes, so it can only read. Use --access edits to let it change files.");
          if (access === "full") out("Warning: with full access it runs any command while you are away.");
          out("It runs while Roots is open, or while this runs: roots schedule serve");
          return EXIT.ok;
        }
        case "remove": case "on": case "off": {
          const row = first ? schedules.find([first, ...rest].join(" ")) : undefined;
          if (!row) return fail(first ? `No single schedule matches "${first}".` : SCHEDULE_USAGE);
          if (sub === "remove") schedules.delete(row.id);
          else schedules.patch(row.id, sub === "on" ? { enabled: 1, nextRunAt: nextRun(parseRule(row.rule), Date.now()) } : { enabled: 0 });
          out(`"${row.name}" ${sub === "remove" ? "removed" : `is ${sub}`}.`);
          return EXIT.ok;
        }
        default: err(SCHEDULE_USAGE); return EXIT.error;
      }
    } catch (e) { return fail(e); }
  });
}

/** Nobody watches these sessions: a request for permission or an answer is refused, so the turn can go on. */
export function refuseWhenUnattended(pool: SessionPool, log: (t: string) => void): () => void {
  return pool.onNotice((n) => {
    log(n.text);
    const ctl = pool.controllerFor(n.sessionId);
    const t = ctl?.getState().activeTurn;
    if (n.kind !== "waiting" || !ctl || !t) return;
    for (const p of t.permissions) void ctl.cancelPermission(p.requestId).catch(() => {});
    for (const q of t.questions) void ctl.answerQuestion(q.requestId, null).catch(() => {});
  });
}

async function serveSchedules(once: boolean): Promise<number> {
  const rt = await createRuntime({ agents: true });
  const pool = new SessionPool(rt.controller);
  const log = (t: string) => out(`${new Date().toLocaleTimeString()}  ${t}`);
  const off = refuseWhenUnattended(pool, log);
  const auto = new Automation(pool, rt.dataDir, (t) => log(t));
  const stop = Promise.withResolvers<void>();
  process.once("SIGINT", () => stop.resolve());
  process.once("SIGTERM", () => stop.resolve());
  try {
    if (once) {
      await auto.runDue(Date.now());
      while (pool.workingInBackground()) { if (await Promise.race([stop.promise.then(() => true), Bun.sleep(500).then(() => false)])) break; }
    } else {
      log("Waiting for scheduled prompts. Press Ctrl+C to stop.");
      auto.start();
      await stop.promise;
    }
    return EXIT.ok;
  } finally { off(); auto.stop(); await pool.dispose(); }
}

export async function cmdMcpServe(a: ParsedArgs): Promise<number> {
  const id = flagStr(a, "session");
  if (!id) { err("roots mcp-serve is started by agents. See roots tasks."); return EXIT.error; }
  const rt = await createRuntime();
  await rt.controller.dispose();
  await serveTasks(id, rt.dataDir, rt.dbPath);
  return EXIT.ok;
}

function dirSize(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    try { n += e.isDirectory() ? dirSize(p) : e.isFile() ? statSync(p).size : 0; } catch { /* vanished */ }
  }
  return n;
}
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

export async function cmdDoctor(a: ParsedArgs): Promise<number> {
  const rt = await createRuntime({ agents: true });
  let bad = 0;
  const line = (ok: boolean | "warn", what: string, detail: string) => { if (ok === false) bad++; out(`${ok === true ? "ok  " : ok === "warn" ? "note" : "FAIL"}  ${what.padEnd(12)} ${detail}`); };
  try {
    line(true, "data", rt.dataDir);
    const db = openDb(rt.dbPath);
    const check = db.sqlite.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check;
    line(check === "ok", "database", `${mb(statSync(rt.dbPath).size)}, ${check === "ok" ? "no damage found" : check}`);
    if (flagBool(a, "vacuum")) { db.sqlite.run("VACUUM"); line(true, "vacuum", `database is now ${mb(statSync(rt.dbPath).size)}`); }
    db.sqlite.close();
    try { await Bun.secrets.get({ service: "roots", name: "__check__" }); line(true, "keychain", "available"); } catch { line("warn", "keychain", "not available: keys must come from the environment"); }
    const g = await git(process.cwd(), ["--version"]).catch(() => undefined);
    line(g?.code === 0, "git", g?.code === 0 ? g.stdout.trim() : "not found");
    line(Bun.which("gh") || Bun.which("glab") ? true : "warn", "pull requests", [Bun.which("gh") && "gh", Bun.which("glab") && "glab"].filter(Boolean).join(", ") || "install gh (GitHub) or glab (GitLab) to use /pr and /issue");
    for (const v of rt.controller.getState().agents) line(!v.allowed || !v.availability?.installed ? "warn" : true, v.instanceId, !v.availability?.installed ? "not installed" : `${v.availability.version ?? "installed"}${v.allowed ? "" : ` - ${v.blockedReason}`}`);
    const wt = join(rt.dataDir, "worktrees");
    if (existsSync(wt)) {
      const used = new Set(rt.controller.repos.sessions.list({ archived: true, sleeping: true, children: true }).map((s) => s.projectPath));
      const all = readdirSync(wt).flatMap((r) => { try { return readdirSync(join(wt, r)).map((d) => join(wt, r, d)); } catch { return []; } });
      const left = all.filter((p) => !used.has(p));
      line(left.length ? "warn" : true, "worktrees", `${all.length}, ${mb(dirSize(wt))}${left.length ? `. No session uses these; check and remove them with git worktree remove:\n${left.map((p) => `        ${p}`).join("\n")}` : ""}`);
    }
    return bad ? EXIT.error : EXIT.ok;
  } finally { await rt.controller.dispose(); }
}
