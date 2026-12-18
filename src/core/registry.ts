import type { ConfigService } from "../config/config.ts";
import type { AgentAdapter, AgentInstanceConfig, DriverContext, DriverDefinition, DriverId } from "./types.ts";

export class DriverRegistry {
  private drivers = new Map<DriverId, DriverDefinition>();
  constructor(defs: DriverDefinition[] = []) { defs.forEach((d) => this.register(d)); }
  register(def: DriverDefinition) { this.drivers.set(def.id, def); }
  get(id: DriverId): DriverDefinition | undefined { return this.drivers.get(id); }
  list(): DriverDefinition[] { return [...this.drivers.values()]; }
}

export class InstanceRegistry {
  constructor(private config: ConfigService) {}
  list(): AgentInstanceConfig[] { return this.config.listInstances().filter((i) => i.enabled !== false); }
  get(id: string): AgentInstanceConfig | undefined { return this.config.getInstance(id); }
}

export class AdapterRegistry {
  private adapters = new Map<string, { adapter: AgentAdapter; config: AgentInstanceConfig }>();
  constructor(private drivers: DriverRegistry, private instances: InstanceRegistry, private ctx: DriverContext) {}

  get(instanceId: string): AgentAdapter {
    const inst = this.instances.get(instanceId);
    const cached = this.adapters.get(instanceId);
    // Safety net: never serve an adapter built from a superseded config object.
    if (cached && cached.config === inst) return cached.adapter;
    if (cached) { this.adapters.delete(instanceId); void cached.adapter.dispose().catch(() => {}); }
    if (!inst) throw new Error(`Unknown agent instance "${instanceId}"`);
    const driver = this.drivers.get(inst.driverId);
    if (!driver) throw new Error(`No driver registered for "${inst.driverId}"`);
    const adapter = driver.createAdapter(inst, this.ctx);
    this.adapters.set(instanceId, { adapter, config: inst });
    return adapter;
  }
  /** Drop cached adapter (e.g. after config change). */
  async evict(instanceId: string) {
    const a = this.adapters.get(instanceId)?.adapter;
    this.adapters.delete(instanceId);
    await a?.dispose().catch(() => {});
  }
  async disposeAll() {
    const all = [...this.adapters.values()].map((x) => x.adapter);
    this.adapters.clear();
    await Promise.allSettled(all.map((a) => a.dispose()));
  }
}
