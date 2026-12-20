import type { DriverDefinition } from "../core/types.ts";
import { genericAcpDriver } from "./acp/generic.ts";
import { antigravityDriver } from "./antigravity/index.ts";
import { claudeDriver } from "./claude/index.ts";
import { codexDriver } from "./codex/index.ts";
import { cursorDriver } from "./cursor/index.ts";
import { grokDriver } from "./grok/index.ts";
import { opencodeDriver } from "./opencode/index.ts";

export { findExecutable } from "./util.ts";

/** All drivers. */
export const allDrivers: DriverDefinition[] = [
  claudeDriver,
  codexDriver,
  cursorDriver,
  grokDriver,
  opencodeDriver,
  antigravityDriver,
  genericAcpDriver,
];
