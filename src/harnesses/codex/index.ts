import { AUTH_METHODS, defaultAuthMethodId } from "../../core/compliance.ts";
import type { DriverDefinition } from "../../core/types.ts";
import { CodexAdapter } from "./adapter.ts";

export const codexDriver: DriverDefinition = {
  id: "codex",
  displayName: "Codex",
  executables: ["codex"],
  authMethods: AUTH_METHODS.codex,
  defaultAuthMethodId: defaultAuthMethodId("codex"),
  createAdapter: (instance, ctx) => new CodexAdapter({ instance, ctx }),
};
