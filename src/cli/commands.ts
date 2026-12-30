import { BLOCKED_MODEL_NOTE } from "../harnesses/opencode/index.ts";
/** Non-interactive commands. All go through createRuntime (same controller/ConfigService as the TUI). */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { attach, mentionedFiles } from "../core/attachments.ts";
import { remove as removeCheckpoints } from "../core/checkpoints.ts";
import { repoRoot } from "../core/git.ts";
import { create as createWorktree } from "../core/worktrees.ts";
import { ACCESS_LEVELS, type AccessLevel } from "../core/types.ts";
import { exportMarkdown } from "./sessionCommands.ts";
import { AUTH_METHODS, RISK_NOTICE, checkAuthAllowed, findAuthMethod } from "../core/compliance.ts";
import type { AgentEvent, PermissionOption } from "../core/types.ts";
import { flagBool, flagStr, type ParsedArgs } from "./args.ts";
import { accountText, agentBilling, agentStatus, billingLabel, cwdName, relTime, table } from "./format.ts";
import { agentLines, signInAgent, signInCommand, signInShown, loginRow } from "./login.ts";
import { createRuntime } from "./runtime.ts";
import { SiwcAuth, fileSiwcLock } from "../core/siwc.ts";
import pkg from "../../package.json";

export const EXIT = { ok: 0, error: 1, blocked: 2, cancelled: 130 } as const;

export const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : s + "\n");
export const err = (s: string) => process.stderr.write(s.endsWith("\n") ? s : s + "\n");

export const HELP = `Roots ${pkg.version} - one terminal interface for multiple coding agents

Usage
  roots [--continue|-c] [--resume <id>] [--agent <id>] [--model <id>]
  roots run "<prompt>" [--agent <id>] [--model <m>] [--effort <level>] [--session <id>] [--allow-permissions]
            [--access ask|edits|auto|full] [--worktree] [--attach <file>]... [--json]
  roots agents                         list agents, install/auth/billing/compliance
  roots agents add <id> --command <exe> [--args a b c | -- a b c]
  roots agents set <instance> <key> <value>
                                       keys: claudeConfigDir <path|-> (Claude login mode: config dir, - clears),
                                             codexHome <path|-> (ChatGPT login mode: Codex folder, - clears),
                                             trustProjectMcp <true|false>
  roots models [instance]
  roots sessions [--search <q>] [--archived] [--json]
  roots sessions show|export|archive|unarchive|delete <id>   (show: --json; export: --output <file>)
  roots usage [7d] [--by agent|project|day]
  roots mcp ...                        MCP servers shared with every agent (roots mcp help)
  roots tasks [on|off]                 let an agent give work to your other agents
  roots theme [dark|light|none]        colors of the window (NO_COLOR turns them off)
  roots host [<server> github|gitlab|-]   say which kind a self-hosted server is
  roots schedule ...                   prompts that run by themselves (roots schedule help)
  roots doctor [--vacuum]              check the installation
  roots login [agent]                  show who each agent is signed in as, or run the agent's own sign-in command
  roots auth [status]
  roots auth use <instance> <methodId> [--confirm-billing-change]
  roots auth optin <instance> <methodId> [--i-understand]
  roots auth optout <instance> <methodId>
  roots auth set-key <SECRET_NAME>     read key from stdin / hidden prompt
  roots auth delete-key <SECRET_NAME>
  roots auth login <codex-instance>    Sign in with ChatGPT (SIWC; needs a registered client ID)
  roots auth logout <codex-instance>   revoke and delete the SIWC tokens
  roots --help | --version

Exit codes (roots run): 0 ok, 1 error, 2 blocked by auth/compliance, 130 cancelled.`;

export async function withRuntime<T>(fn: (rt: Awaited<ReturnType<typeof createRuntime>>) => Promise<T>, opts: { agents?: boolean } = {}): Promise<T> {
  const rt = await createRuntime(opts);
  try { return await fn(rt); } finally { await rt.controller.dispose(); }
}

export async function cmdAgents(a: ParsedArgs): Promise<number> {
  const [sub, ...rest] = a.positionals.slice(1);
  if (sub === "add") {
    const id = rest[0];
    const command = flagStr(a, "command");
    if (!id || !command) { err("Usage: roots agents add <id> --command <exe> [--args a b c]"); return EXIT.error; }
    const args = [...((a.flags.args as string[] | undefined) ?? []), ...a.rest];
    return withRuntime(async (rt) => {
      try {
        const cfg = rt.controller.config.addAcpInstance({ id, displayName: flagStr(a, "name") ?? id, executable: command, args: args.length ? args : undefined });
        out(`Added ACP agent "${cfg.id}" (${command}${args.length ? " " + args.join(" ") : ""}).`);
        return EXIT.ok;
      } catch (e) { err(String(e instanceof Error ? e.message : e)); return EXIT.error; }
    });
  }
  if (sub === "set") {
    const [id, key, value] = rest;
    if (!id || !key || value === undefined) { err("Usage: roots agents set <instance> <claudeConfigDir|codexHome|trustProjectMcp> <value>"); return EXIT.error; }
    return withRuntime(async (rt) => {
      try {
        rt.controller.config.setInstanceOption(id, key, value);
        out(`${id}: ${key} ${value === "-" ? "cleared" : `set to ${value}`}.`);
        return EXIT.ok;
      } catch (e) { err(String(e instanceof Error ? e.message : e)); return EXIT.error; }
    });
  }
  return withRuntime(async (rt) => {
    await rt.controller.refreshAgents({ probe: "all" }); // explicit request: probe auth for every allowed agent
    const st = rt.controller.getState();
    out(table(
      ["ID", "NAME", "INSTALLED", "AUTH", "ACCOUNT", "BILLING", "BLOCKED", "NOTE"],
      st.agents.map((v) => [
        v.instanceId, v.displayName,
        v.availability?.installed ? `yes${v.availability.version ? " " + v.availability.version : ""}` : v.error ? "error" : "no",
        v.auth ? (v.auth.ready ? "ready" : "not ready") : "-",
        accountText(v.auth) || "-",
        billingLabel(agentBilling(v)).slice(1, -1),
        v.allowed ? "-" : (v.blockedReason ?? "blocked"),
        v.error ?? (v.auth && !v.auth.ready ? v.auth.detail : "-"),
      ]),
    ));
    return EXIT.ok;
  });
}

export async function cmdLogin(a: ParsedArgs): Promise<number> {
  const only = a.positionals[1];
  return withRuntime(async (rt) => {
    const ctl = rt.controller;
    if (only) {
      if (!ctl.config.getInstance(only)) { err(`Unknown agent "${only}".`); return EXIT.error; }
      await ctl.refreshAgents({ probe: [only] });
      out(await signInAgent(ctl, only));
      return EXIT.ok;
    }
    await ctl.refreshAgents({ probe: "all" });
    const agents = ctl.getState().agents;
    out(agentLines(agents));
    for (const v of agents) {
      const inst = ctl.config.getInstance(v.instanceId);
      const cmd = inst && loginRow(v).state === "signin" ? signInCommand(inst, v.availability?.executablePath) : undefined;
      if (inst && cmd) out(`  ${v.displayName}: ${signInShown(cmd, inst)}`);
    }
    return EXIT.ok;
  }, { agents: true });
}

export async function cmdModels(a: ParsedArgs): Promise<number> {
  const only = a.positionals[1];
  return withRuntime(async (rt) => {
    // Explicit request: probe only what was asked for.
    if (only) await rt.controller.probeAgent(only); else await rt.controller.refreshAgents({ probe: "all" });
    const st = rt.controller.getState();
    const list = only ? st.agents.filter((v) => v.instanceId === only) : st.agents;
    if (only && !list.length) { err(`Unknown agent "${only}".`); return EXIT.error; }
    for (const v of list) {
      const s = agentStatus(v);
      out(`${v.displayName} (${v.instanceId})${v.models.length ? "" : ` - none listed (${s.reason ?? s.text})`}`);
      for (const m of v.models.filter((m) => !m.description?.includes(BLOCKED_MODEL_NOTE))) out(`  ${m.id}${m.displayName && m.displayName !== m.id ? `  ${m.displayName}` : ""}${m.isDefault ? "  (default)" : ""}`);
    }
    return EXIT.ok;
  }, { agents: true });
}

export async function cmdSessions(a: ParsedArgs): Promise<number> {
  const q = flagStr(a, "search");
  const [, sub, id] = a.positionals;
  const json = flagBool(a, "json");
  return withRuntime(async (rt) => {
    const ctl = rt.controller;
    if (sub) {
      const row = id ? ctl.repos.sessions.find(id) : undefined;
      if (!["show", "export", "archive", "unarchive", "delete"].includes(sub)) { err(`Unknown command "sessions ${sub}". See roots --help.`); return EXIT.error; }
      if (!row) { err(id ? `No single session matches "${id}".` : `Usage: roots sessions ${sub} <id>`); return EXIT.error; }
      if (sub === "show") {
        if (json) out(JSON.stringify({ ...row, messages: ctl.repos.messages.listBySession(row.id).map(({ id: mid, seq, role, instanceId, modelId, content, status, createdAt }) => ({ id: mid, seq, role, instanceId, modelId, content, status, createdAt })) }, null, 2));
        else out(exportMarkdown(ctl, row));
      } else if (sub === "export") {
        const file = resolve(flagStr(a, "output") ?? `roots-${row.id.slice(0, 8)}.md`);
        try { await writeFile(file, exportMarkdown(ctl, row), { flag: "wx", mode: 0o600 }); } catch (e) { err((e as NodeJS.ErrnoException).code === "EEXIST" ? `${file} already exists.` : String(e)); return EXIT.error; }
        out(`Saved ${file}`);
      } else if (sub === "delete") {
        if (row.homePath) { err(`This session has a worktree (${row.projectPath}). Open it in Roots and use /delete, which checks for work you would lose.`); return EXIT.error; }
        if (!flagBool(a, "yes")) {
          if (!process.stdin.isTTY) { err("Add --yes to delete without a question."); return EXIT.error; }
          if ((await ask(`Delete "${row.title}" and its history? Type "yes": `)).trim() !== "yes") { err("Not deleted."); return EXIT.error; }
        }
        await ctl.deleteSession(row.id);
        await removeCheckpoints(row.projectPath, row.id).catch(() => {});
        out("Deleted.");
      } else {
        ctl.patchSession(row.id, { archivedAt: sub === "archive" ? Date.now() : null });
        out(sub === "archive" ? "Archived." : "Back in the list.");
      }
      return EXIT.ok;
    }
    const rows = q ? ctl.searchSessions(q) : ctl.listSessions({ archived: flagBool(a, "archived") ? "only" : false, sleeping: true, children: true });
    if (json) { out(JSON.stringify(rows, null, 2)); return EXIT.ok; }
    if (!rows.length) { out(q ? `No sessions match "${q}".` : "No sessions yet."); return EXIT.ok; }
    out(table(["ID", "UPDATED", "AGENT", "TITLE", "PROJECT"], rows.map((r) => [r.id, relTime(r.updatedAt), r.activeInstanceId ?? "-", r.title, r.projectPath])));
    return EXIT.ok;
  });
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let buf = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (d: string) => {
      for (const ch of d) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") { done(); return; }
        if (ch === "\u0003") { buf = ""; done(); return; }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    const done = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      process.stderr.write("\n");
      resolve(buf);
    };
    stdin.on("data", onData);
  });
}

async function readAllStdin(): Promise<string> {
  let s = "";
  for await (const c of process.stdin) s += c;
  return s;
}

function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((res) => rl.question(q, (a) => { rl.close(); res(a); }));
}

/** A secret typed without echo, or piped in. Never from argv: other users can see that. */
export const readSecretValue = async (name: string) => (process.stdin.isTTY ? await readHidden(`${name} (hidden): `) : await readAllStdin()).trim();

const knownSecrets = () => [...new Set(Object.values(AUTH_METHODS).flat().map((m) => m.secretName).filter((x): x is string => !!x))];

export async function cmdAuth(a: ParsedArgs): Promise<number> {
  const [, sub = "status", ...rest] = a.positionals;
  return withRuntime(async (rt) => {
    const ctl = rt.controller;
    const cfg = ctl.config;
    if (sub === "status") {
      // Local facts only (config + compliance). Readiness needs the agent: see `roots agents`.
      for (const inst of cfg.listInstances()) {
        const gate = checkAuthAllowed(inst);
        out(`${inst.displayName} (${inst.id})${inst.enabled === false ? " [disabled]" : ""}  selected: ${inst.authMethodId ?? "-"}  ${gate.allowed ? "allowed" : `blocked: ${gate.reason}`}`);
        for (const m of AUTH_METHODS[inst.driverId] ?? []) {
          const opted = (inst.optedInAuthMethods ?? []).includes(m.id);
          out(`   ${m.id === inst.authMethodId ? "*" : " "} ${m.id}  ${billingLabel(m.mode)}  ${m.compliance}${m.compliance === "unclear" ? (opted ? " (opted in)" : " (off)") : ""}`);
        }
      }
      return EXIT.ok;
    }
    if (sub === "use") {
      const [id, methodId] = rest;
      if (!id || !methodId) { err("Usage: roots auth use <instance> <methodId> [--confirm-billing-change]"); return EXIT.error; }
      const inst = cfg.getInstance(id);
      if (!inst) { err(`Unknown agent "${id}".`); return EXIT.error; }
      const m = findAuthMethod(inst.driverId, methodId);
      if (m?.compliance === "restricted") { err(`${m.label} is restricted by provider terms and cannot be selected.\n${m.notes ?? ""}`.trim()); return EXIT.blocked; }
      try {
        cfg.setAuthMethod(id, methodId, { confirmBillingChange: flagBool(a, "confirm-billing-change") });
      } catch (e) {
        err(`${e instanceof Error ? e.message : e}${String(e).includes("Billing") ? "\nRe-run with --confirm-billing-change to accept." : ""}`);
        return EXIT.error;
      }
      out(`${inst.displayName}: auth method set to ${methodId} ${billingLabel(m!.mode)}.`);
      if (m!.compliance === "unclear") out(`Note: this method is off until you opt in: roots auth optin ${id} ${methodId}`);
      return EXIT.ok;
    }
    if (sub === "optin" || sub === "optout") {
      const [id, methodId] = rest;
      if (!id || !methodId) { err(`Usage: roots auth ${sub} <instance> <methodId>`); return EXIT.error; }
      const inst = cfg.getInstance(id);
      const m = inst ? findAuthMethod(inst.driverId, methodId) : undefined;
      if (!inst || !m) { err(`Unknown agent/method "${id}" "${methodId}".`); return EXIT.error; }
      if (sub === "optout") { cfg.optOut(id, methodId); out(`Opted out of ${methodId} for ${id}.`); return EXIT.ok; }
      if (m.compliance === "restricted") { err(`${m.label} is restricted by provider terms; opt-in is not possible.`); return EXIT.blocked; }
      if (m.compliance === "permitted") { out(`${m.label} is already permitted; no opt-in needed.`); return EXIT.ok; }
      out([`Method:     ${m.label} (${m.id}) ${billingLabel(m.mode)}`, `Compliance: ${m.compliance}`, `Evidence:   ${m.evidence}`, m.notes ? `Notes:      ${m.notes}` : "", "", RISK_NOTICE, ""].filter((l, i, arr) => l || arr[i - 1] !== "").join("\n"));
      if (!flagBool(a, "i-understand")) {
        if (!process.stdin.isTTY) { err("Opt-in needs an interactive confirmation (type yes) or --i-understand."); return EXIT.error; }
        const ans = (await ask('Type "yes" to opt in: ')).trim();
        if (ans !== "yes") { err("Not opted in."); return EXIT.error; }
      }
      cfg.optIn(id, methodId);
      out(`Opted in to ${methodId} for ${id}.`);
      return EXIT.ok;
    }
    if (sub === "login" || sub === "logout") {
      const id = rest[0];
      const inst = id ? cfg.getInstance(id) : undefined;
      if (!inst || inst.driverId !== "codex") { err(`Usage: roots auth ${sub} <codex-instance>   (e.g. codex)`); return EXIT.error; }
      const siwc = new SiwcAuth({ secrets: rt.secrets, prefs: cfg.preferences, lock: fileSiwcLock() });
      if (sub === "logout") {
        const { revoked } = await siwc.logout();
        out(revoked ? "Signed out: refresh token revoked, local tokens deleted." : "Local tokens deleted, but remote revocation was not confirmed. Disconnect Roots in ChatGPT Settings to be sure.");
        return EXIT.ok;
      }
      try {
        await siwc.login({ print: out });
      } catch (e) { err(`Sign-in failed: ${e instanceof Error ? e.message : e}`); return EXIT.error; }
      out("Signed in with ChatGPT. Tokens are stored in the OS keychain.");
      if (inst.authMethodId !== "chatgpt_siwc") out(`To use it: roots auth use ${inst.id} chatgpt_siwc --confirm-billing-change`);
      return EXIT.ok;
    }
    if (sub === "set-key") {
      const name = rest[0];
      if (!name || !knownSecrets().includes(name)) { err(`Usage: roots auth set-key <SECRET_NAME>\nKnown names: ${knownSecrets().join(", ")}`); return EXIT.error; }
      const value = await readSecretValue(name);
      if (!value) { err("No key provided; nothing stored."); return EXIT.error; }
      try { await rt.secrets.set(name, value); } catch (e) { err(`Could not store the key in the OS keychain: ${e instanceof Error ? e.message : e}`); return EXIT.error; }
      out(`Stored ${name} in the OS keychain.`);
      return EXIT.ok;
    }
    if (sub === "delete-key") {
      const name = rest[0];
      if (!name || !knownSecrets().includes(name)) { err(`Usage: roots auth delete-key <SECRET_NAME>\nKnown names: ${knownSecrets().join(", ")}`); return EXIT.error; }
      try { out((await rt.secrets.delete(name)) ? `Deleted ${name}.` : `${name} was not stored.`); return EXIT.ok; }
      catch (e) { err(`Keychain error: ${e instanceof Error ? e.message : e}`); return EXIT.error; }
    }
    err(`Unknown auth command "${sub}". See roots --help.`);
    return EXIT.error;
  });
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

/**
 * Choose how to answer a permission request. Returns the chosen option, or "cancel" for the cancelled
 * outcome. Never falls back to an arbitrary option: unattended answers and unclear input cancel (or take an
 * explicit deny option when the user is at the keyboard and just pressed enter).
 */
export async function pickOption(opts: PermissionOption[], title: string, allow: boolean, askFn: (q: string) => Promise<string> = ask, tty = !!process.stdin.isTTY): Promise<PermissionOption | "cancel"> {
  if (!allow || !tty) return "cancel";
  const deny = opts.find((o) => o.decision === "deny");
  const fallback = deny ?? "cancel";
  err(`\nPermission requested: ${title}`);
  opts.forEach((o, i) => err(`  ${i + 1}. ${o.label}`));
  const ans = (await askFn(`Choose [1-${opts.length}] (default: ${deny ? deny.label : "cancel"}): `)).trim();
  const n = Number(ans);
  return Number.isInteger(n) && n >= 1 && n <= opts.length ? opts[n - 1]! : fallback;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function cmdRun(a: ParsedArgs): Promise<number> {
  const json = flagBool(a, "json");
  const quiet = flagBool(a, "quiet");
  const access = flagStr(a, "access");
  if (access && !(ACCESS_LEVELS as readonly string[]).includes(access)) { err("Access is ask, edits, auto or full."); return EXIT.error; }
  const info = (s: string) => { if (!json && !quiet) err(s); };
  let prompt = a.positionals.slice(1).join(" ").trim();
  if (!prompt && !process.stdin.isTTY) prompt = (await readAllStdin()).trim();
  if (!prompt) { err('Usage: roots run "<prompt>" [--agent id] [--model m] [--session id]'); return EXIT.error; }
  const rt = await createRuntime({ agents: true });
  const ctl = rt.controller;
  let cancelled = false;
  let failed: string | undefined;
  let blocked = false;
  let lastChar = "\n";
  let signals = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    const code = sig === "SIGINT" ? EXIT.cancelled : 143;
    cancelled = true;
    if (++signals > 1) {
      // Second signal: stop waiting for a graceful shutdown.
      void Promise.race([ctl.dispose(), sleep(2000)]).finally(() => process.exit(code));
      return;
    }
    void ctl.cancel().finally(async () => { await Promise.race([ctl.dispose(), sleep(2000)]); process.exit(code); });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const sid = flagStr(a, "session");
    if (sid) {
      const wasFull = ctl.repos.sessions.find(sid)?.access === "full";
      await ctl.resumeSession(sid, { access: access as AccessLevel | undefined });
      if (wasFull && !access) info("Full access has ended for this session. It now asks before each action. Add --access full to turn it on again.");
    }
    else if (flagBool(a, "worktree")) {
      const repo = (await repoRoot(process.cwd())) ?? process.cwd();
      const wt = await createWorktree({ repo, dataDir: rt.dataDir, name: prompt.slice(0, 40), base: flagStr(a, "base") });
      await ctl.newSession(wt.path, { homePath: repo, branch: wt.branch, baseRef: wt.baseRef });
      info(`worktree: ${wt.path} (${wt.branch})`);
    } else await ctl.newSession(process.cwd());
    if (access) ctl.setAccess(access as AccessLevel);
    const cwd = ctl.getState().session!.projectPath;
    const files = [...((a.flags.attach as string[] | undefined) ?? []).map((f) => attach(f, process.cwd())), ...mentionedFiles(prompt, cwd)];
    const agent = flagStr(a, "agent");
    const model = flagStr(a, "model");
    if (agent) {
      if (!(await ctl.switchAgent(agent, model))) { err(ctl.getState().error ?? "Agent is blocked."); return EXIT.blocked; }
    } else if (model) await ctl.setModel(model);

    const st = ctl.getState();
    const view = st.agents.find((v) => v.instanceId === st.session?.activeInstanceId);
    if (!view) { err("No agent selected. Use --agent <id>."); return EXIT.error; }
    if (!view.allowed) { err(view.blockedReason ?? "Agent is blocked by compliance policy."); return EXIT.blocked; }
    if (view.availability && !view.availability.installed) { err(`${view.displayName} is not installed${view.availability.error ? `: ${view.availability.error}` : ""}.`); return EXIT.error; }
    const effort = flagStr(a, "effort");
    if (effort) info(await ctl.setEffort(effort.toLowerCase()));
    // Auth readiness is checked by the controller's gate on send (code "auth_blocked" -> exit 2).

    let permQueue: Promise<void> = Promise.resolve();
    ctl.subscribe((n) => {
      if (n.kind !== "event") return;
      const e: AgentEvent = n.event;
      if (json) out(JSON.stringify(e));
      switch (e.type) {
        case "message.delta": if (json || quiet) break; process.stdout.write(e.text); lastChar = e.text.slice(-1) || lastChar; break;
        case "tool.started": info(`⏺ ${e.title}`); break;
        case "tool.completed": info(`  ${e.status === "completed" ? "ok" : "failed"}${e.files?.length ? ` (${e.files.join(", ")})` : ""}`); break;
        case "execution.error":
          failed = e.message;
          if (e.meta?.code === "auth_blocked") blocked = true;
          break;
        case "question.requested":
          permQueue = permQueue.then(async () => {
            let answers: Record<string, string[]> | null = null;
            if (process.stdin.isTTY && !json && !quiet) {
              answers = {};
              for (const x of e.questions) {
                err(`\n${x.text}`);
                x.options.forEach((o, i) => err(`  ${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ""}`));
                const t = x.secret ? await readHidden("Answer (hidden): ") : (await ask(x.multiSelect ? "Answers, separated by commas: " : "Answer: ")).trim();
                if (!t) { answers = null; break; }
                answers[x.id] = (x.multiSelect ? t.split(",").map((y) => y.trim()) : [t]).map((y) => x.options[Number(y) - 1]?.label ?? y);
              }
            }
            if (ctl.getState().activeTurn?.questions.some((x) => x.requestId === e.requestId)) await ctl.answerQuestion(e.requestId, answers);
          }).catch((x) => { err(`error: could not answer the question: ${x instanceof Error ? x.message : x}`); });
          break;
        case "permission.requested":
          // One prompt at a time, even when the agent asks for several at once.
          permQueue = permQueue.then(async () => {
            // Already answered by the access level.
            if (!ctl.getState().activeTurn?.permissions.some((x) => x.requestId === e.requestId)) return;
            const o = await pickOption(e.options, e.title, flagBool(a, "allow-permissions"));
            info(`permission "${e.title}": ${o === "cancel" ? "cancelled" : o.label}`);
            await (o === "cancel" ? ctl.cancelPermission(e.requestId) : ctl.respondToPermission(e.requestId, o.id));
          }).catch((x) => { err(`error: could not answer permission request: ${x instanceof Error ? x.message : x}`); });
          break;
      }
    });
    await ctl.send(prompt, files.length ? { attachments: files } : {});
    if (lastChar !== "\n") process.stdout.write("\n");
    if (cancelled) return EXIT.cancelled;
    const s2 = ctl.getState();
    if (failed ?? s2.error) {
      const msg = failed ?? s2.error!;
      err(`error: ${msg}`);
      return blocked ? EXIT.blocked : EXIT.error;
    }
    return EXIT.ok;
  } catch (e) {
    err(`error: ${e instanceof Error ? e.message : e}`);
    return EXIT.error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await ctl.dispose();
  }
}
