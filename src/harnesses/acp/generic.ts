/** Generic ACP driver: instance.executable / args / env decide what to spawn. Unclear compliance: opt-in only. */
import { AUTH_METHODS } from "../../core/compliance.ts";
import type { DriverDefinition } from "../../core/types.ts";
import { AcpAdapter } from "./adapter.ts";

export const genericAcpDriver: DriverDefinition = {
  id: "acp",
  displayName: "Generic ACP agent",
  executables: [],
  authMethods: AUTH_METHODS.acp,
  // No default: the only method is "unclear" and requires explicit opt-in.
  createAdapter: (instance, ctx) =>
    new AcpAdapter({
      driverId: "acp",
      instance,
      ctx,
      executables: instance.executable ? [instance.executable] : [],
      command: (exe) => ({ command: exe, args: instance.args ?? [] }),
      buildEnv: () => ({}),
    }),
};
