import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { AUTH_METHODS, assertNoSilentBillingChange, defaultAuthMethodId, findAuthMethod } from "../core/compliance.ts";
import type { AgentInstanceConfig, DriverId } from "../core/types.ts";
import type { InstanceRepo, PrefsRepo } from "../storage/repositories.ts";

const BUILTIN_DRIVERS: { id: DriverId; displayName: string }[] = [
  { id: "claude", displayName: "Claude Code" },
  { id: "codex", displayName: "Codex" },
  { id: "cursor", displayName: "Grok Build (Cursor)" },
  { id: "grok", displayName: "Grok Build (xAI CLI)" },
  { id: "opencode", displayName: "OpenCode" },
  { id: "antigravity", displayName: "Antigravity" },
];

/** Old default names of built-in instances (renamed 2026-11-30). A stored name is updated only if it equals one of these. */
const OLD_DEFAULT_NAMES: Record<string, string> = { cursor: "Cursor", grok: "Grok" };

const LEGACY_CLAUDE_SUBSCRIPTION = "claude_subscription";
const CLAUDE_CODE_LOGIN = "claude_code_login";

/**
 * Stored instances from before claude_code_login existed may name the old restricted
 * "claude_subscription" method. Map it to the new method but never carry the opt-in over:
 * the user must opt in again for the new method.
 */
export function migrateInstance(i: AgentInstanceConfig): AgentInstanceConfig {
  if (i.authMethodId !== LEGACY_CLAUDE_SUBSCRIPTION && !(i.optedInAuthMethods ?? []).includes(LEGACY_CLAUDE_SUBSCRIPTION)) return i;
  const out: AgentInstanceConfig = { ...i };
  if (out.authMethodId === LEGACY_CLAUDE_SUBSCRIPTION) out.authMethodId = CLAUDE_CODE_LOGIN;
  if (out.optedInAuthMethods) out.optedInAuthMethods = out.optedInAuthMethods.filter((x) => x !== LEGACY_CLAUDE_SUBSCRIPTION && x !== CLAUDE_CODE_LOGIN);
  return out;
}

export interface AcpInstanceInput {
  id: string;
  displayName: string;
  executable: string;
  args?: string[];
  env?: Record<string, string>;
}

export type InstanceChangeListener = (instanceId: string, prev: AgentInstanceConfig | undefined, next: AgentInstanceConfig) => void;

export class ConfigService {
  private instances = new Map<string, AgentInstanceConfig>();
  private changeListeners = new Set<InstanceChangeListener>();

  constructor(private instanceRepo: InstanceRepo, private prefs: PrefsRepo) {
    this.reload();
  }

  /** Built-in defaults, with DB rows merged over them. */
  reload() {
    this.instances.clear();
    for (const d of BUILTIN_DRIVERS) {
      this.instances.set(d.id, { id: d.id, driverId: d.id, displayName: d.displayName, authMethodId: defaultAuthMethodId(d.id), enabled: true });
    }
    for (const row of this.instanceRepo.list()) {
      const base = this.instances.get(row.id);
      const merged = { ...base, ...row };
      // A stored cursor instance with no method used to mean cursor_login (now opt-in). Keep that meaning
      // instead of silently taking the new default (the API key): billing must not change by itself.
      if (row.driverId === "cursor" && !row.authMethodId) merged.authMethodId = "cursor_login";
      if (base && row.displayName === OLD_DEFAULT_NAMES[row.id]) merged.displayName = base.displayName;
      this.instances.set(row.id, migrateInstance(merged));
    }
  }

  /** Subscribe to instance config changes (auth method, opt-ins, new instances). Returns unsubscribe. */
  onChange(l: InstanceChangeListener): () => void {
    this.changeListeners.add(l);
    return () => this.changeListeners.delete(l);
  }

  listInstances(): AgentInstanceConfig[] { return [...this.instances.values()]; }
  getInstance(id: string): AgentInstanceConfig | undefined { return this.instances.get(id); }

  /** Non-secret preferences (SIWC client/host IDs). Never store tokens here. */
  get preferences(): PrefsRepo { return this.prefs; }
  get lastInstanceId(): string | undefined { return this.prefs.get<string>("lastInstanceId"); }
  set lastInstanceId(v: string | undefined) { if (v) this.prefs.set("lastInstanceId", v); }
  get lastModelByInstance(): Record<string, string> { return this.prefs.get<Record<string, string>>("lastModelByInstance") ?? {}; }
  setLastModel(instanceId: string, modelId: string) {
    this.prefs.set("lastModelByInstance", { ...this.lastModelByInstance, [instanceId]: modelId });
  }
  clearLastModel(instanceId: string) {
    const { [instanceId]: _drop, ...rest } = this.lastModelByInstance;
    this.prefs.set("lastModelByInstance", rest);
  }

  efforts(instanceId: string): Record<string, string> {
    return this.prefs.get<Record<string, string>>(`efforts:${instanceId}`) ?? {};
  }

  setEffort(instanceId: string, modelId: string, level: string) {
    this.prefs.set(`efforts:${instanceId}`, { ...this.efforts(instanceId), [modelId]: level });
  }

  /** Auth method a native session was created/resumed under (key: `${rootsSessionId}:${instanceId}`). */
  getNativeAuthMethod(key: string): string | undefined {
    return (this.prefs.get<Record<string, string>>("nativeAuthMethods") ?? {})[key];
  }
  setNativeAuthMethod(key: string, methodId: string | undefined) {
    const cur = this.prefs.get<Record<string, string>>("nativeAuthMethods") ?? {};
    if (cur[key] === methodId) return;
    const next = { ...cur };
    if (methodId === undefined) delete next[key]; else next[key] = methodId;
    this.prefs.set("nativeAuthMethods", next);
  }

  private save(cfg: AgentInstanceConfig) {
    const prev = this.instances.get(cfg.id);
    this.instanceRepo.upsert(cfg);
    this.instances.set(cfg.id, cfg);
    for (const l of [...this.changeListeners]) {
      try { l(cfg.id, prev, cfg); } catch { /* a listener must not break config writes */ }
    }
  }
  private require(id: string): AgentInstanceConfig {
    const i = this.instances.get(id);
    if (!i) throw new Error(`Unknown agent instance "${id}"`);
    return i;
  }

  /** Change auth method; refuses a silent change of billing mode. */
  setAuthMethod(instanceId: string, methodId: string, opts: { confirmBillingChange: boolean }) {
    const inst = this.require(instanceId);
    const next = findAuthMethod(inst.driverId, methodId);
    if (!next) throw new Error(`Unknown auth method "${methodId}" for ${inst.driverId}`);
    const prev = findAuthMethod(inst.driverId, inst.authMethodId ?? defaultAuthMethodId(inst.driverId));
    assertNoSilentBillingChange(prev?.mode, next.mode, opts.confirmBillingChange);
    this.save({ ...inst, authMethodId: methodId });
  }

  /** Opt in to an "unclear" method. Restricted methods can never be opted into. */
  optIn(instanceId: string, methodId: string) {
    const inst = this.require(instanceId);
    const m = findAuthMethod(inst.driverId, methodId);
    if (!m) throw new Error(`Unknown auth method "${methodId}" for ${inst.driverId}`);
    if (m.compliance === "restricted") throw new Error(`${m.label} is restricted by provider terms; opt-in is not possible.`);
    const set = new Set(inst.optedInAuthMethods ?? []);
    set.add(methodId);
    this.save({ ...inst, optedInAuthMethods: [...set] });
  }
  optOut(instanceId: string, methodId: string) {
    const inst = this.require(instanceId);
    this.save({ ...inst, optedInAuthMethods: (inst.optedInAuthMethods ?? []).filter((x) => x !== methodId) });
  }

  /** Set a non-secret per-instance setting. `-` clears a folder setting. */
  setInstanceOption(instanceId: string, key: string, value: string) {
    const inst = this.require(instanceId);
    const only = key === "codexHome" ? "codex" : "claude";
    if (inst.driverId !== only) throw new Error(`"${key}" is a ${only === "codex" ? "Codex" : "Claude"}-only setting; "${instanceId}" is a ${inst.driverId} agent.`);
    if (key === "claudeConfigDir" || key === "codexHome") {
      const v = value === "-" ? undefined : value.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
      if (v !== undefined && !v.trim()) throw new Error(`${key} must be a directory path, or - to clear it.`);
      if (key === "codexHome" && v !== undefined && !(isAbsolute(v) && statSync(v, { throwIfNoEntry: false })?.isDirectory())) throw new Error(`codexHome must be the full path of a folder that exists: ${v}`);
      this.save({ ...inst, [key]: v });
    } else if (key === "trustProjectMcp") {
      if (value !== "true" && value !== "false") throw new Error("trustProjectMcp must be true or false.");
      this.save({ ...inst, trustProjectMcp: value === "true" });
    } else {
      throw new Error(`Unknown setting "${key}". Supported: claudeConfigDir, trustProjectMcp, codexHome.`);
    }
  }

  addAcpInstance(i: AcpInstanceInput): AgentInstanceConfig {
    if (this.instances.has(i.id)) throw new Error(`Instance "${i.id}" already exists`);
    const cfg: AgentInstanceConfig = {
      id: i.id, driverId: "acp", displayName: i.displayName, executable: i.executable, args: i.args, env: i.env,
      authMethodId: AUTH_METHODS.acp[0]!.id, enabled: true,
    };
    this.save(cfg);
    return cfg;
  }
}
