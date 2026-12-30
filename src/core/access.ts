import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AccessLevel, AgentEvent, PermissionOption } from "./types.ts";

type Requested = Extract<AgentEvent, { type: "permission.requested" }>;

const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** Real location of a path that may not exist yet: resolves links in the part that does. Undefined for a link that cannot be resolved. */
function realTarget(p: string): string | undefined {
  let head = resolve(p);
  const tail: string[] = [];
  while (true) {
    try { return join(realpathSync(head), ...tail); } catch { /* not there yet: go up */ }
    if (isLink(head)) return undefined;
    const up = dirname(head);
    if (up === head) return resolve(p);
    tail.unshift(basename(head));
    head = up;
  }
}

/** Inside the project after links are resolved, and not in its Git data (hooks there run as commands). */
export function isProjectFile(path: string, cwd: string): boolean {
  if (!isAbsolute(path)) return false;
  const root = realTarget(cwd);
  const target = realTarget(path);
  if (!root || !target) return false;
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && !rel.split(sep).includes(".git");
}

/**
 * For agents that always ask: the option Roots picks for the user at this access level, or undefined to ask.
 * Only ever "allow once", so lowering the level later takes full effect.
 */
export function decideForUser(level: AccessLevel, e: Requested, cwd: string): PermissionOption | undefined {
  // Antigravity sends its questions as permission requests: only the user can answer those.
  if (e.toolCallId?.startsWith("interaction_")) return undefined;
  const once = e.options.find((o) => o.decision === "allow_once");
  if (!once) return undefined;
  if (level === "full") return once;
  if (level === "edits" && e.toolKind === "edit" && e.paths?.length && e.paths.every((p) => isProjectFile(p, cwd))) return once;
  return undefined;
}
