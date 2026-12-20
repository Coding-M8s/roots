import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { theme } from "../theme.ts";
import type { PermissionRequest } from "../../core/controller.ts";
import type { PermissionOption } from "../../core/types.ts";

/**
 * Keyboard select of the agent's own permission options. Never auto-approves:
 * highlight starts on a deny/cancel option and Enter is required.
 * Esc = deny (or cancel); if the agent offers neither, onCancel aborts the turn.
 */
export function PermissionPrompt({ request, onRespond, onCancel, isActive = true, queued = 0 }: {
  request: PermissionRequest;
  /** Number of further requests waiting behind this one. */
  queued?: number;
  onRespond: (optionId: string) => void;
  onCancel: () => void;
  isActive?: boolean;
}) {
  const opts = request.options;
  const safe = opts.findIndex((o) => o.decision === "deny" || o.decision === "cancel");
  const [idx, setIdx] = useState(Math.max(0, safe));
  useInput((input, key) => {
    if (key.upArrow || input === "k") setIdx((i) => (i - 1 + opts.length) % opts.length);
    else if (key.downArrow || input === "j" || key.tab) setIdx((i) => (i + 1) % opts.length);
    else if (/^[1-9]$/.test(input) && Number(input) <= opts.length) setIdx(Number(input) - 1);
    else if (key.return) { const o = opts[idx]; if (o) onRespond(o.id); }
    else if (key.escape) {
      const o: PermissionOption | undefined = opts.find((x) => x.decision === "deny") ?? opts.find((x) => x.decision === "cancel");
      if (o) onRespond(o.id); else onCancel();
    }
  }, { isActive });
  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={theme().warn} paddingX={1}>
      <Text color={theme().warn} bold>Permission requested</Text>
      <Text>{request.title}</Text>
      {request.detail ? <Text dimColor>{request.detail.split("\n").slice(0, 8).join("\n")}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {opts.map((o, i) => (
          <Text key={o.id} bold={i === idx} color={i === idx ? theme().select : undefined}>{i === idx ? "❯ " : "  "}{i + 1}. {o.label}</Text>
        ))}
      </Box>
      <Text dimColor>↑/↓ select · enter confirm · esc deny{queued > 0 ? ` · ${queued} more waiting` : ""}</Text>
    </Box>
  );
}
