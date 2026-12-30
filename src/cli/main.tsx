#!/usr/bin/env bun
import React from "react";
import { render } from "ink";
import pkg from "../../package.json";
import { App } from "./App.tsx";
import { flagBool, flagStr, parseArgs } from "./args.ts";
import { HELP, cmdAgents, cmdAuth, cmdLogin, cmdModels, cmdRun, cmdSessions } from "./commands.ts";
import { cmdSetup } from "./setup.ts";
import { printStartupImage } from "./branding.ts";
import { setTheme } from "./theme.ts";
import { TerminalNotifications } from "./terminalNotifications.ts";
import { createRuntime } from "./runtime.ts";
import { SessionPool } from "../core/pool.ts";
import { cmdDoctor, cmdHost, cmdMcp, cmdMcpServe, cmdSchedule, cmdTasks, cmdTheme, cmdUsage } from "./toolCommands.ts";

const RESTORE = "\x1b[?25h\x1b[?2004l\x1b[<u";
const FORCE_DISPOSE_MS = 2000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Set by the interactive session: best-effort teardown used by the fatal-error handlers. */
let emergency: ((code: number) => Promise<void>) | undefined;
const fatal = (label: string) => (e: unknown) => {
  const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
  const run = emergency ?? (async () => {});
  void run(1).finally(() => { try { process.stderr.write(`roots: ${label}: ${msg}\n`); } catch { /* ignore */ } process.exit(1); });
};
process.on("unhandledRejection", fatal("unhandled rejection"));
process.on("uncaughtException", fatal("uncaught exception"));

// Roots needs a Unix shell and Unix process groups. On Windows it runs in WSL only.
if (process.platform === "win32") {
  process.stderr.write("Roots does not run on Windows itself. Use WSL: open your Linux system there and install Roots in it.\n");
  process.exit(1);
}

async function interactive(a: ReturnType<typeof parseArgs>): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('roots needs an interactive terminal. Use `roots run "<prompt>"` for non-interactive use.\n');
    return 1;
  }
  const rt = await createRuntime();
  setTheme(rt.controller.config.preferences.get<string>("theme"));
  const pool = new SessionPool(rt.controller);
  const imagePrinted = printStartupImage();
  void rt.controller.startAgents(); // cached rows now, detection in the background
  let exiting = false;
  const terminal = new TerminalNotifications((text) => process.stdout.write(text));
  const restoreTerminal = () => {
    terminal.close();
    process.stdout.write(RESTORE);
  };
  process.on("exit", () => { try { restoreTerminal(); } catch { /* ignore */ } });
  terminal.start();
  const app = render(
    <App
      controller={rt.controller}
      pool={pool}
      automation
      cwd={process.cwd()}
      dataDir={rt.dataDir}
      dbPath={rt.dbPath}
      imagePrinted={imagePrinted}
      terminal={terminal}
      initial={{ continue: flagBool(a, "continue"), resume: flagStr(a, "resume"), agent: flagStr(a, "agent"), model: flagStr(a, "model") }}
    />,
    { exitOnCtrlC: false, kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] } },
  );
  terminal.listen(process.stdin);
  let signals = 0;
  /** Terminal is always restored, even if controller disposal hangs (bounded). */
  const teardown = async (code: number, graceful: boolean) => {
    try { app.unmount(); } catch { /* ignore */ }
    try { restoreTerminal(); } catch { /* ignore */ }
    if (graceful) { try { await pool.cancelAll(); } catch { /* ignore */ } }
    try { await Promise.race([pool.dispose(), sleep(FORCE_DISPOSE_MS)]); } catch { /* ignore */ }
    try { process.stdout.write(RESTORE); } catch { /* ignore */ }
    process.exit(code);
  };
  const shutdown = async (code: number) => {
    if (exiting) return;
    exiting = true;
    await teardown(code, true);
  };
  emergency = (code) => { exiting = true; return teardown(code, false); };
  /** First signal: graceful. Second: force (short dispose timeout), then exit. */
  const onSignal = (code: number) => {
    if (++signals > 1) { exiting = true; void teardown(code, false); return; }
    void shutdown(code);
  };
  process.on("SIGINT", () => onSignal(130));
  process.on("SIGTERM", () => onSignal(143));
  process.on("SIGHUP", () => onSignal(129));
  try { await app.waitUntilExit(); } catch (e) { process.stderr.write(`roots: ${e instanceof Error ? e.message : e}\n`); await shutdown(1); }
  await shutdown(0);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let a;
  try { a = parseArgs(argv); } catch (e) { process.stderr.write(`roots: ${e instanceof Error ? e.message : e}\n`); return 1; }
  if (flagBool(a, "help")) { process.stdout.write(HELP + "\n"); return 0; }
  if (flagBool(a, "version")) { process.stdout.write(`${pkg.version}\n`); return 0; }
  const cmd = a.positionals[0];
  switch (cmd) {
    case undefined: return interactive(a);
    case "help": process.stdout.write(HELP + "\n"); return 0;
    case "version": process.stdout.write(`${pkg.version}\n`); return 0;
    case "agents": return cmdAgents(a);
    case "models": return cmdModels(a);
    case "sessions": return cmdSessions(a);
    case "run": return cmdRun(a);
    case "auth": return cmdAuth(a);
    case "setup": return cmdSetup(a);
    case "login": return cmdLogin(a);
    case "usage": return cmdUsage(a);
    case "mcp": return cmdMcp(a);
    case "tasks": return cmdTasks(a);
    case "theme": return cmdTheme(a);
    case "host": return cmdHost(a);
    case "schedule": return cmdSchedule(a);
    case "doctor": return cmdDoctor(a);
    case "mcp-serve": return cmdMcpServe(a); // started by agents, not by people
    default:
      process.stderr.write(`roots: unknown command "${cmd}". See roots --help.\n`);
      return 1;
  }
}

// Entry point. bin/roots imports this file, so it runs on import.
process.exit(await main(process.argv.slice(2)));
