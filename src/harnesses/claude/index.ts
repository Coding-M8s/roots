import { AUTH_METHODS, defaultAuthMethodId } from "../../core/compliance.ts";
import type { DriverDefinition } from "../../core/types.ts";
import { ClaudeAdapter } from "./adapter.ts";

export const claudeDriver: DriverDefinition = {
  id: "claude",
  displayName: "Claude Code",
  executables: ["claude"],
  authMethods: AUTH_METHODS.claude,
  defaultAuthMethodId: defaultAuthMethodId("claude"),
  createAdapter: (instance, ctx) => new ClaudeAdapter({ instance, ctx }),
};
