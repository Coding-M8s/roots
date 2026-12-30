/** Slash command execution. UI-agnostic: talks to the controller and a small context. */
import type { ControllerState, RootsController } from "../core/controller.ts";
import { AUTH_METHODS, defaultAuthMethodId, findAuthMethod } from "../core/compliance.ts";
import { SLASH_COMMANDS, parseSlash } from "./slash.ts";
import { KEY_BINDINGS_PREF, changeBinding, keyLabel, keyRows, readBindings, type KeyBindings } from "./keyBindings.ts";
import { toolDisplay, type SavedToolOutput } from "./toolDisplay.ts";
import { notifyMode } from "./terminalNotifications.ts";
import { THEME_NAMES, noColor, parseTheme, setTheme, themeName } from "./theme.ts";
import { accountText, agentBilling, agentName, agentStatus, billingLabel, cwdName, findAgent, printable, relTime, table } from "./format.ts";
import type { Tone } from "./transcript.ts";
import type { DiffResult } from "../core/git.ts";
import type { SessionPool } from "../core/pool.ts";
import type { Attachment } from "../core/types.ts";
import type { PickerItem } from "./components/Picker.tsx";
import { editHosts } from "../core/hosting.ts";
import { agentLines } from "./login.ts";
import { openPicker, runSessionCommand } from "./sessionCommands.ts";

/** A probe younger than this is reused by menus. */
export const PROBE_FRESH_MS = 30_000;

export type Overlay =
  | { kind: "agent" }
  | { kind: "model"; agentId: string; switchAgent: boolean; /** One list of all ready agents. */ all?: boolean }
  | { kind: "login" }
  | { kind: "resume" }
  | { kind: "auth"; instanceId: string }
  | { kind: "tool-output"; outputs: SavedToolOutput[] }
  | { kind: "diff"; title: string; diff: DiffResult }
  | { kind: "pick"; title: string; subtitle?: string; items: PickerItem[]; onPick: (id: string) => unknown }
  | { kind: "confirm"; message: string; onYes: () => void | Promise<void> };

export interface SlashCtx {
  /** The open session's controller. After pool.open/newSession use pool.current. */
  ctl: RootsController;
  pool: SessionPool;
  /** Put text in the composer, after anything already typed. */
  compose: (text: string) => void;
  addAttachment: (a: Attachment) => void;
  removePaste?: () => void;
  /** Print the session again after its history changed. */
  redraw: () => void;
  runProjectCommand: (name: string, command: string, cwd: string) => void;
  cwd: string;
  dataDir: string;
  dbPath: string;
  say: (text: string, tone?: Tone) => void;
  open: (o: Overlay) => void;
  clear: () => void;
  exit: () => void;
}

export function helpText(bindings: KeyBindings = {}): string {
  return [
    "Commands",
    ...SLASH_COMMANDS.map((c) => `  /${(c.name + (c.args ? " " + c.args : "")).padEnd(20)} ${c.description}`),
    "",
    "Prompt keys",
    ...keyRows(bindings),
    "  Use /keys for every shortcut and to change prompt keys.",
    "  Type a trailing backslash for a newline or @name to complete a file.",
    "  Pastes of 32 KB or more attach as text. /paste remove detaches the last paste.",
    "  //name sends the agent's own command /name.",
    `  In /diff, ${keyLabel("diff", "search")} searches, ${keyLabel("diff", "previous-match")} and ${keyLabel("diff", "next-match")} move between matches, and ${keyLabel("diff", "whitespace")} toggles whitespace changes.`,
  ].join("\n");
}

export const HELP_TEXT = helpText();

export function agentsText(state: ControllerState): string {
  return table(
    ["", "ID", "NAME", "INSTALLED", "AUTH", "ACCOUNT", "BILLING", "STATUS"],
    state.agents.map((a) => {
      const st = agentStatus(a);
      return [
        a.instanceId === state.session?.activeInstanceId ? "*" : "",
        a.instanceId, a.displayName,
        a.availability?.installed ? `yes${a.availability.version ? " " + a.availability.version : ""}` : "no",
        a.auth ? (a.auth.ready ? "ready" : "not ready") : "-",
        accountText(a.auth) || "-",
        billingLabel(agentBilling(a)),
        st.text === "ready" ? "ok" : `${st.text}${st.reason ? `: ${st.reason}` : ""}`,
      ];
    }),
  );
}

/** Auth methods for one instance with compliance status and evidence. */
export function authText(ctl: RootsController, instanceId: string): string {
  const inst = ctl.config.getInstance(instanceId);
  if (!inst) return `Unknown agent "${instanceId}".`;
  const sel = inst.authMethodId ?? defaultAuthMethodId(inst.driverId);
  const lines = [`${inst.displayName} (${inst.id}) auth methods:`];
  for (const m of AUTH_METHODS[inst.driverId] ?? []) {
    const opted = (inst.optedInAuthMethods ?? []).includes(m.id);
    const flag = m.compliance === "restricted" ? "restricted (disabled)" : m.compliance === "unclear" ? (opted ? "unclear (opted in)" : "unclear (off, opt-in required)") : "permitted";
    lines.push(`  ${m.id === sel ? "*" : " "} ${m.id}  ${billingLabel(m.mode)}  ${flag}`, `      ${m.label}`, `      evidence: ${m.evidence}`);
  }
  return lines.join("\n");
}

export function authItems(ctl: RootsController, instanceId: string) {
  const inst = ctl.config.getInstance(instanceId);
  if (!inst) return [];
  const sel = inst.authMethodId ?? defaultAuthMethodId(inst.driverId);
  return (AUTH_METHODS[inst.driverId] ?? []).map((m) => {
    const opted = (inst.optedInAuthMethods ?? []).includes(m.id);
    const blocked = m.compliance === "restricted" || (m.compliance === "unclear" && !opted);
    return {
      id: m.id, label: m.label, current: m.id === sel, disabled: blocked,
      tag: `${billingLabel(m.mode)} ${m.compliance}${blocked ? (m.compliance === "restricted" ? " · disabled" : " · opt-in required") : ""}`,
      detail: m.evidence,
    };
  });
}

/** Apply a chosen auth method. Different billing mode requires an explicit confirm step. */
export async function chooseAuth(ctx: SlashCtx, instanceId: string, methodId: string) {
  const inst = ctx.ctl.config.getInstance(instanceId);
  if (!inst) return ctx.say(`Unknown agent "${instanceId}".`, "error");
  const next = findAuthMethod(inst.driverId, methodId);
  const prev = findAuthMethod(inst.driverId, inst.authMethodId ?? defaultAuthMethodId(inst.driverId));
  if (!next) return ctx.say(`Unknown auth method "${methodId}".`, "error");
  const apply = async (confirm: boolean) => {
    try {
      ctx.ctl.config.setAuthMethod(instanceId, methodId, { confirmBillingChange: confirm });
      await ctx.ctl.refreshAgents({ probe: [instanceId] });
      ctx.say(`${inst.displayName}: auth method set to ${next.label} ${billingLabel(next.mode)}.`);
      if (methodId === "chatgpt_siwc") ctx.say(`Sign in from a terminal with: roots auth login ${instanceId}`);
    } catch (e) {
      ctx.say(e instanceof Error ? e.message : String(e), "error");
    }
  };
  if (prev && prev.mode !== next.mode && prev.mode !== "unknown") {
    ctx.open({
      kind: "confirm",
      message: `Billing mode would change from ${billingLabel(prev.mode)} to ${billingLabel(next.mode)} for ${inst.displayName}. Switch?`,
      onYes: () => apply(true),
    });
  } else {
    await apply(false);
  }
}

export async function runSlash(ctx: SlashCtx, line: string): Promise<void> {
  const p = parseSlash(line);
  if (!p) return ctx.say("Not a command.", "error");
  const { ctl } = ctx;
  const state = ctl.getState();
  const sess = state.session;
  switch (p.name) {
    case "help": case "?": return ctx.say(helpText(readBindings(ctl.config.preferences.get(KEY_BINDINGS_PREF))), "dim");
    case "keys": {
      const prefs = ctl.config.preferences;
      const bindings = readBindings(prefs.get(KEY_BINDINGS_PREF));
      if (!p.arg) {
        return ctx.say([
          ...keyRows(bindings, true),
          "",
          "Use /keys <shortcut> <Ctrl+letter or Alt+letter>. Use default to reset.",
          "Only shortcuts with a name in parentheses can change.",
        ].join("\n"), "dim");
      }
      const [action, key, extra] = p.arg.toLowerCase().split(/\s+/);
      if (!action || !key || extra) return ctx.say("Use /keys <shortcut> <key>.", "dim");
      try {
        const next = changeBinding(bindings, action, key);
        prefs.set(KEY_BINDINGS_PREF, next);
        return ctx.say(`${action} uses ${keyLabel("composer", action, next)}.`, "dim");
      } catch (e) {
        return ctx.say(e instanceof Error ? e.message : String(e), "dim");
      }
    }
    case "short-text": {
      const [id, model, extra] = p.arg.split(/\s+/);
      if (id === "off" && !model) {
        ctl.setShortText();
        return ctx.say("Short text suggestions are off.", "dim");
      }
      if (!id) {
        const choice = ctl.shortTextChoice();
        return ctx.say(choice
          ? `Short text uses ${choice.instanceId} with ${choice.modelId}. Use /short-text off to stop.`
          : "Short text suggestions are off. Use /short-text <agent> <model> to enable them.", "dim");
      }
      if (!model || extra) return ctx.say("Use /short-text <agent> <model> or /short-text off.", "dim");
      const choice = ctl.shortTextOption(id, model);
      ctx.open({
        kind: "confirm",
        message: `Use ${printable(id)} with ${printable(model)} for session titles and Git drafts? This uses the selected plan or credits.`,
        onYes: () => { ctl.setShortText(choice); ctx.say("Short text suggestions are on.", "dim"); },
      });
      return;
    }
    case "exit": case "quit": return ctx.exit();
    case "agents": {
      // Results younger than 30 s are reused. Older ones show as they are and refresh behind. Only an agent we know nothing about is waited for.
      const unknown = (a: ControllerState["agents"][number]) => a.allowed && !a.error && (!a.availability || (a.availability.installed && !a.auth));
      const runs = ctl.getState().agents.map((a) => ({ a, p: ctl.probeAgent(a.instanceId, { maxAgeMs: PROBE_FRESH_MS }).catch(() => undefined) }));
      await Promise.all(runs.filter((r) => unknown(r.a)).map((r) => r.p));
      const st = ctl.getState();
      return ctx.say(agentLines(st.agents, st.session?.activeInstanceId), "dim");
    }
    case "login": return ctx.open({ kind: "login" });
    case "agent": {
      if (!p.arg) return ctx.open({ kind: "agent" });
      const id = state.agents.find((a) => a.instanceId === p.arg || a.displayName.toLowerCase() === p.arg.toLowerCase())?.instanceId;
      if (!id) return ctx.say(`Unknown agent "${p.arg}". /agents lists them.`, "error");
      const ok = await ctl.switchAgent(id);
      return ok ? ctx.say(`Switched to ${agentName(ctl.getState(), id)}. Context will be handed off on your next message.`, "dim") : undefined;
    }
    case "models": {
      const id = sess?.activeInstanceId;
      if (!id) return ctx.say("No agent selected. Use /agent.", "error");
      void ctl.probeAgent(id, { maxAgeMs: PROBE_FRESH_MS }).catch(() => {}); // fills the open list in
      return ctx.open({ kind: "model", agentId: id, switchAgent: false });
    }
    case "model": {
      const id = sess?.activeInstanceId;
      if (!id) return ctx.say("No agent selected. Use /agent.", "error");
      if (!p.arg) return ctx.open({ kind: "model", agentId: id, switchAgent: false, all: true });
      if (p.arg.toLowerCase() === "default") { await ctl.clearModel(); return ctx.say("Model reset to the agent's default.", "dim"); }
      await ctl.setModel(p.arg);
      return ctx.say(`Model set to ${p.arg}.`, "dim");
    }
    case "effort": {
      if (p.arg) return ctx.say(await ctl.setEffort(p.arg.toLowerCase()), "dim");
      const levels = await ctl.effortLevels();
      if (!levels.length) return ctx.say("This model does not report effort levels.", "dim");
      ctx.open({
        kind: "pick",
        title: "Effort",
        items: levels.map((level) => ({ id: level, label: level, current: ctl.activeEffort() === level })),
        onPick: async (level) => ctx.say(await ctl.setEffort(level), "dim"),
      });
      return;
    }
    case "plan": {
      if (!(await ctl.supportsPlan())) return ctx.say("This agent does not support plan mode.", "dim");
      if (p.arg === "stop") {
        await ctl.stopPlan();
        return ctx.say("Planning stopped.", "dim");
      }
      if (p.arg === "accept") { await ctl.acceptPlan(); return; }
      if (p.arg) {
        await ctl.draftPlan(p.arg);
        if (ctl.getState().plan?.text) ctx.say("Type feedback to revise the plan, or use /plan to review it.", "dim");
        return;
      }
      if (!ctl.getState().plan?.text) { ctx.compose("/plan "); return; }
      ctx.open({
        kind: "pick",
        title: "Plan",
        items: [
          { id: "accept", label: "Accept and start work" },
          { id: "revise", label: "Send feedback" },
          { id: "stop", label: "Stop planning" },
        ],
        onPick: async (choice) => {
          if (choice === "accept") await ctl.acceptPlan();
          else if (choice === "revise") ctx.compose("/plan ");
          else { await ctl.stopPlan(); ctx.say("Planning stopped.", "dim"); }
        },
      });
      return;
    }
    case "notify": {
      const mode = p.arg.toLowerCase();
      const prefs = ctl.config.preferences;
      if (!mode) return ctx.say(`Notifications ${notifyMode(prefs.get("notify"))}.`, "dim");
      if (mode !== "on" && mode !== "off" && mode !== "bell") return ctx.say("Use /notify on, off or bell.", "dim");
      prefs.set("notify", mode);
      return ctx.say(`Notifications ${mode}.`, "dim");
    }
    case "new": await ctx.pool.newSession(sess?.homePath ?? sess?.projectPath ?? ctx.cwd); return;
    case "resume": {
      if (!p.arg) { openPicker(ctx, {}); return; }
      await ctx.pool.open(p.arg);
      return;
    }
    case "sessions": openPicker(ctx, p.arg ? { search: p.arg } : {}); return;
    case "tools": {
      const mode = p.arg.toLowerCase();
      const prefs = ctl.config.preferences;
      if (!mode) return ctx.say(`Tool display: ${toolDisplay(prefs.get("toolDisplay"))}.`, "dim");
      if (mode !== "all" && mode !== "failed" && mode !== "none") return ctx.say("Use /tools all, failed or none.", "dim");
      prefs.set("toolDisplay", mode);
      return ctx.say(`Tool display: ${mode}.`, "dim");
    }
    case "status": {
      if (!sess) return ctx.say("No session.", "error");
      const a = findAgent(state, sess.activeInstanceId);
      const maps = ctl.nativeMappings();
      return ctx.say([
        `session   ${sess.id}  "${sess.title}"`,
        `project   ${sess.homePath ?? sess.projectPath}`,
        ...(sess.branch ? [`worktree  ${sess.projectPath} (branch ${sess.branch})`] : []),
        `access    ${sess.access}`,
        ...(sess.prUrl ? [`pull req  ${sess.prUrl}`] : []),
        `agent     ${agentName(state, sess.activeInstanceId)}`,
        `model     ${sess.activeModelId ?? "default"}`,
        `billing   ${billingLabel(agentBilling(a))}`,
        ...(accountText(a?.auth) ? [`account   ${accountText(a?.auth)}`] : []),
        `auth      ${a?.blockedReason ? `blocked: ${a.blockedReason}` : a?.auth ? `${a.auth.ready ? "ready" : "not ready"} (${a.auth.detail})` : "unknown"}`,
        `native sessions mapped: ${maps.length}${maps.length ? " (" + maps.map((m) => m.instanceId).join(", ") + ")" : ""}`,
      ].join("\n"), "dim");
    }
    case "auth": {
      const id = p.arg || sess?.activeInstanceId;
      if (!id) return ctx.say("No agent selected.", "error");
      if (!ctl.config.getInstance(id)) return ctx.say(`Unknown agent "${id}".`, "error");
      ctx.say(authText(ctl, id), "dim");
      return ctx.open({ kind: "auth", instanceId: id });
    }
    case "theme": {
      const cur = ctl.config.preferences.get<string>("theme");
      if (!p.arg) return ctx.say(`Theme: ${themeName()}${noColor() ? " (NO_COLOR is set)" : ""}. Choose: ${THEME_NAMES.join(", ")}. /theme <name> saves it.`, "dim");
      const name = parseTheme(p.arg);
      ctl.config.preferences.set("theme", name);
      setTheme(name);
      return ctx.say(`Theme: ${name}${noColor() ? ". NO_COLOR is set, so there are no colors." : name === cur ? "" : ". Text already on screen keeps its colors."}`, "dim");
    }
    case "host": {
      try { return ctx.say(editHosts(ctl.config.preferences, p.arg ? p.arg.split(/\s+/) : []), "dim"); }
      catch (e) { return ctx.say(e instanceof Error ? e.message : String(e), "error"); }
    }
    case "config": {
      const inst = ctl.config.listInstances().map((i) => [i.id, i.driverId, i.authMethodId ?? "-", (i.optedInAuthMethods ?? []).join(",") || "-", i.enabled === false ? "disabled" : "enabled"]);
      return ctx.say([`data dir  ${ctx.dataDir}`, `database  ${ctx.dbPath}`, "", table(["INSTANCE", "DRIVER", "AUTH METHOD", "OPTED IN", ""], inst)].join("\n"), "dim");
    }
    case "permissions":
      return ctx.say([
        "Every session starts with access level ask: the agent asks before it edits files or runs commands.",
        "Esc denies. /access changes the level for this session only. Full access needs a confirmation each time.",
        "Claude and Codex enforce the level themselves. For the other agents, Roots answers their requests for you:",
        "with edits it accepts only edits of files inside the project, with full it accepts everything.",
      ].join("\n"), "dim");
    case "rename": {
      if (!sess) return ctx.say("No session.", "error");
      if (!p.arg) return ctx.say("Usage: /rename <title>", "error");
      ctl.renameSession(sess.id, p.arg);
      return ctx.say(`Session renamed to "${p.arg}".`, "dim");
    }
    case "clear": return ctx.clear();
    default: {
      if (await runSessionCommand(ctx, p.name, p.arg)) return;
      // Not ours: the agent may know it.
      if ((await ctl.agentCommands()).some((c) => c.name === p.name)) { void ctl.submit(line.trim(), { raw: true }).catch((e) => ctx.say(String(e), "error")); return; }
      return ctx.say(`Unknown command /${p.name}. Try /help. If it is the agent's own command, type //${p.name}.`, "error");
    }
  }
}
