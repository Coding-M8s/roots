/** `roots setup`: connect one agent by answering questions in the terminal. */
import { createInterface } from "node:readline";
import type { ConfigService } from "../config/config.ts";
import { AUTH_METHODS, checkAuthAllowed, defaultAuthMethodId, findAuthMethod } from "../core/compliance.ts";
import type { AgentView } from "../core/controller.ts";
import { SiwcAuth, fileSiwcLock } from "../core/siwc.ts";
import type { AgentInstanceConfig, AuthMethodSpec, DriverId } from "../core/types.ts";
import type { ParsedArgs } from "./args.ts";
import { OPTIN_PROMPT, optinNotice, readHidden, storeKey } from "./auth.ts";
import { EXIT, err, out, withRuntime } from "./commands.ts";
import { loginRow, signInAgent, signInCommand, signInShown } from "./login.ts";
import type { Runtime } from "./runtime.ts";

export interface SetupIo {
  /** Resolves with undefined when the person stops (Ctrl+C or end of input). */
  ask(question: string): Promise<string | undefined>;
  askHidden(question: string): Promise<string>;
  print(line: string): void;
}

const AGENTS: Partial<Record<DriverId, { program: string; company?: string; plan?: string }>> = {
  claude: { program: "claude", company: "Anthropic", plan: "Claude" },
  codex: { program: "codex", company: "OpenAI", plan: "ChatGPT" },
  cursor: { program: "cursor-agent", company: "Cursor", plan: "Cursor" },
  grok: { program: "grok", company: "xAI", plan: "Grok or X" },
  antigravity: { program: "agy", company: "Google", plan: "Antigravity" },
  opencode: { program: "opencode" },
};

const selectedId = (i: AgentInstanceConfig) => i.authMethodId ?? defaultAuthMethodId(i.driverId);

/** Who bills for a method, in plain words. */
function billing(driverId: DriverId, m: AuthMethodSpec | undefined): string {
  const who = AGENTS[driverId];
  if (!m || !who?.company) return "Roots does not know who bills you.";
  if (m.id === "codex_provider_key") return "Your own model provider bills you for your key.";
  if (m.mode === "subscription") return `Your ${who.plan} plan with ${who.company} pays.`;
  return `${who.company} bills you for the use of your API key.`;
}

/** The billing change question. Only the typed word "yes" accepts it. */
async function confirmBilling(inst: AgentInstanceConfig, next: AuthMethodSpec, io: SetupIo): Promise<boolean> {
  io.print(`\nThis changes who bills you.\nNow:        ${billing(inst.driverId, findAuthMethod(inst.driverId, selectedId(inst)))}\nAfter this: ${billing(inst.driverId, next)}`);
  return (await io.ask('Type "yes" to change it: '))?.trim() === "yes";
}

/**
 * Ask everything the plan login needs, then record it. The only place where setup records an opt-in.
 * Nothing changes unless each question gets the typed "yes".
 */
export async function selectPlanLogin(cfg: ConfigService, instanceId: string, method: AuthMethodSpec, io: SetupIo): Promise<boolean> {
  const inst = cfg.getInstance(instanceId)!;
  const selected = selectedId(inst) === method.id;
  const optIn = method.compliance === "unclear" && !(selected && (inst.optedInAuthMethods ?? []).includes(method.id));
  if (optIn) {
    io.print("\n" + optinNotice(method));
    if ((await io.ask(OPTIN_PROMPT))?.trim() !== "yes") { io.print("Not opted in. Nothing changed."); return false; }
  }
  if (!selected) {
    if (!(await confirmBilling(inst, method, io))) { io.print("Nothing changed."); return false; }
    cfg.setAuthMethod(instanceId, method.id, { confirmBillingChange: true });
  }
  if (optIn) cfg.optIn(instanceId, method.id);
  return true;
}

/** The key method and the plan method that this agent has and the rules allow. */
function methodsFor(inst: AgentInstanceConfig, siwcConfigured: boolean): { key?: AuthMethodSpec; plan?: AuthMethodSpec } {
  const usable = AUTH_METHODS[inst.driverId].filter((m) => m.compliance !== "restricted" && checkAuthAllowed({ ...inst, authMethodId: m.id, optedInAuthMethods: [m.id] }).allowed);
  const plans = usable.filter((m) => m.mode === "subscription" && (m.id !== "chatgpt_siwc" || siwcConfigured || selectedId(inst) === m.id));
  return {
    key: usable.find((m) => m.mode === "api_key" && m.secretName),
    // Keep the plan method in use. Else OpenAI's own sign-in for other apps, when it is set up.
    plan: plans.find((m) => m.id === selectedId(inst)) ?? plans.find((m) => m.compliance === "permitted") ?? plans[0],
  };
}

const isReady = (v: AgentView | undefined) => !!v && v.allowed && !v.error && v.auth?.ready === true;

export async function runSetup(rt: Pick<Runtime, "controller" | "secrets">, io: SetupIo, only?: string): Promise<number> {
  const ctl = rt.controller;
  const cfg = ctl.config;
  const siwc = new SiwcAuth({ secrets: rt.secrets, prefs: cfg.preferences, lock: fileSiwcLock() });
  io.print("Checking your agents …");
  await ctl.refreshAgents({ probe: "all" });
  const views = ctl.getState().agents.filter((v) => AGENTS[v.driverId as DriverId] && cfg.getInstance(v.instanceId)?.enabled !== false);
  const installed = views.filter((v) => v.availability?.installed);
  const width = Math.max(0, ...views.map((v) => v.displayName.length));
  for (const v of views) {
    const n = installed.indexOf(v);
    io.print(`${n < 0 ? "  -" : `  ${n + 1}.`.slice(-3)} ${v.displayName.padEnd(width)}  ${n < 0 ? "not installed" : `installed, ${isReady(v) ? "ready" : "not ready"}`}`);
  }
  if (!installed.length) {
    io.print(`No agent is installed. Install one of these programs, then run \`roots setup\` again: ${Object.values(AGENTS).map((a) => a.program).join(", ")}.`);
    return EXIT.error;
  }

  let view: AgentView | undefined;
  if (only) {
    view = views.find((v) => v.instanceId === only);
    if (!view) { io.print(`Unknown agent "${only}". Use one of: ${views.map((v) => v.instanceId).join(", ")}.`); return EXIT.error; }
    if (!installed.includes(view)) { io.print(`${view.displayName} is not installed. Install \`${AGENTS[view.driverId as DriverId]!.program}\`, then run \`roots setup ${only}\` again.`); return EXIT.error; }
  } else {
    const first = Math.max(0, installed.findIndex((v) => !isReady(v)));
    const answer = (await io.ask(`Which agent do you want to connect? Type a number (default: ${first + 1}): `))?.trim();
    view = answer === undefined ? undefined : installed[answer ? Number(answer) - 1 : first];
    if (!view) { io.print("Nothing changed."); return EXIT.error; }
  }
  const id = view.instanceId;
  const name = view.displayName;
  const inst = cfg.getInstance(id)!;

  /** The same check as `roots agents`, and one line that says what to do. */
  const finish = async (): Promise<number> => {
    const v = await ctl.probeAgent(id);
    if (isReady(v)) {
      cfg.lastInstanceId = id; // a new conversation starts with the agent that was just connected
      io.print(`${name} is ready. Type \`roots\` in your project.`);
      return EXIT.ok;
    }
    const reason = v?.blockedReason ?? v?.error ?? v?.auth?.detail ?? "Roots could not check it.";
    io.print(`${name} is not ready: ${reason.replace(/\.?$/, ".")} Then run \`roots setup ${id}\` again.`);
    return v && !v.allowed ? EXIT.blocked : EXIT.error;
  };

  if (inst.driverId === "opencode") {
    io.print("OpenCode uses its own providers. To add one, run `opencode auth login`.");
    return finish();
  }

  const { key, plan } = methodsFor(inst, !!siwc.configuredClientId());
  const choices = [
    ...(key ? [{ label: "API key (the safe choice)", method: key }] : []),
    ...(plan ? [{ label: "Your plan login", method: plan }] : []),
  ];
  if (isReady(view)) io.print(`${name} is already ready. To change nothing, press Enter.`);
  io.print(`\nHow do you want to pay for ${name}?\n${choices.map((c, i) => `  ${i + 1}. ${c.label}`).join("\n")}`);
  const answer = (await io.ask(`Type ${choices.map((_, i) => i + 1).join(" or ")}: `))?.trim();
  if (answer === "" && isReady(view)) { io.print(`${name} is ready. Type \`roots\` in your project.`); return EXIT.ok; }
  const method = choices[Number(answer) - 1]?.method;
  if (!method) { io.print("Nothing changed."); return EXIT.error; }

  if (method.mode === "api_key") {
    const secret = method.secretName!;
    const value = (await io.askHidden(`Paste your ${secret} (hidden): `)).trim();
    if (!value) { io.print("No key provided; nothing stored."); return EXIT.error; }
    const change = selectedId(inst) !== method.id;
    if (change && !(await confirmBilling(inst, method, io))) { io.print("Nothing changed."); return EXIT.error; }
    const problem = await storeKey(rt.secrets, secret, value);
    if (problem) { io.print(problem); return EXIT.error; }
    io.print(`Stored ${secret} in the OS keychain.`);
    if (change) cfg.setAuthMethod(id, method.id, { confirmBillingChange: true });
    return finish();
  }

  if (!(await selectPlanLogin(cfg, id, method, io))) return EXIT.error;
  const now = await ctl.probeAgent(id);
  if (now && loginRow(now).state === "signin") {
    if (method.id === "chatgpt_siwc") {
      try { await siwc.login({ print: io.print }); } catch (e) { io.print(`Sign-in failed: ${e instanceof Error ? e.message : e}`); }
    } else {
      const current = cfg.getInstance(id)!;
      const command = signInCommand(current, now.availability?.executablePath);
      if (command) io.print(await signInAgent(ctl, id));
      const after = await ctl.probeAgent(id);
      if (after && loginRow(after).state === "signin") {
        const shown = command ? signInShown(command, current) : `${AGENTS[current.driverId]!.program} login`;
        io.print(`To sign in, run \`${shown}\` in another terminal.`);
        await io.ask("Press Enter to check again: ");
      }
    }
  }
  if (method.id === "antigravity_login") io.print("Roots cannot check this sign-in before the first prompt. If it fails, run `agy login`.");
  return finish();
}

function ask(question: string): Promise<string | undefined> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.on("close", () => resolve(undefined)); // Ctrl+C or end of input. After an answer this does nothing.
    rl.question(question, (answer) => { resolve(answer); rl.close(); });
  });
}

export async function cmdSetup(a: ParsedArgs): Promise<number> {
  // A key or a "yes" from a pipe is not a person's answer.
  if (!process.stdin.isTTY) { err("Run `roots setup` in a terminal. It asks you questions."); return EXIT.error; }
  return withRuntime((rt) => runSetup(rt, { ask, askHidden: readHidden, print: out }, a.positionals[1]));
}
