import React, { useState } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { useShortcuts } from "../keyBindings.ts";
import type { QuestionRequest } from "../../core/controller.ts";
import type { QuestionAnswers } from "../../core/types.ts";
import { theme } from "../theme.ts";

/** The agent's questions, one at a time. Enter confirms, Space ticks in a multi-choice list, Esc dismisses all of them. */
export function QuestionPrompt({ request, onAnswer, isActive = true }: {
  request: QuestionRequest;
  onAnswer: (answers: QuestionAnswers | null) => void;
  isActive?: boolean;
}) {
  const shortcuts = useShortcuts("question");
  const [n, setN] = useState(0);
  const [idx, setIdx] = useState(0);
  const [ticked, setTicked] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [warn, setWarn] = useState("");
  const [answers] = useState<QuestionAnswers>({});
  const q = request.questions[n]!;
  const canType = !!q.allowText || !q.options.length;
  const rows = q.options.length + (canType ? 1 : 0);
  const typing = canType && idx === q.options.length;

  const commit = () => {
    const typed = text.trim();
    const chosen = q.multiSelect ? [...ticked, ...(typed ? [typed] : [])] : typing ? (typed ? [typed] : []) : [q.options[idx]!.label];
    if (!chosen.length && q.required !== false) { setWarn(q.multiSelect ? "Tick at least one answer (Space)." : "Type an answer."); return; }
    answers[q.id] = chosen;
    if (n + 1 === request.questions.length) { onAnswer(answers); return; }
    setN(n + 1); setIdx(0); setTicked([]); setText(""); setWarn("");
  };
  useInput((input, key) => {
    const action = shortcuts.action(input, key);
    setWarn("");
    if (action === "close") onAnswer(null);
    else if (action === "accept") commit();
    else if (action === "previous") setIdx((i) => (i - 1 + rows) % rows);
    else if (action === "next") setIdx((i) => (i + 1) % rows);
    else if (typing) {
      if (action === "backspace") setText((t) => [...t].slice(0, -1).join(""));
      else if (!key.ctrl && !key.meta && input) setText((t) => t + input.replace(/[\r\n]+/g, " "));
    } else if (action === "toggle" && q.multiSelect) {
      const l = q.options[idx]!.label;
      setTicked((t) => (t.includes(l) ? t.filter((x) => x !== l) : [...t, l]));
    } else if (action === "option" && Number(input) <= rows) setIdx(Number(input) - 1);
  }, { isActive });
  usePaste((t) => { if (typing) setText((x) => x + t.replace(/[\r\n]+/g, " ")); }, { isActive });

  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={theme().accent} paddingX={1}>
      <Text bold color={theme().accent}>{request.title ?? "The agent asks"}{request.questions.length > 1 ? ` (${n + 1}/${request.questions.length})` : ""}</Text>
      <Text>{q.header ? `${q.header}: ` : ""}{q.text}</Text>
      <Box flexDirection="column" marginTop={1}>
        {q.options.map((o, i) => (
          <Box key={o.label} flexDirection="column">
            <Text bold={i === idx} color={i === idx ? theme().select : undefined}>{i === idx ? "❯ " : "  "}{q.multiSelect ? (ticked.includes(o.label) ? "[x] " : "[ ] ") : `${i + 1}. `}{o.label}</Text>
            {o.description ? <Text dimColor>     {o.description}</Text> : null}
          </Box>
        ))}
        {canType && (
          <Text color={typing ? theme().select : undefined}>{typing ? "❯ " : "  "}{q.options.length ? "Other: " : ""}{q.secret ? "•".repeat(text.length) : text}{typing ? <Text inverse> </Text> : null}</Text>
        )}
      </Box>
      {warn ? <Text color={theme().warn}>{warn}</Text> : null}
      <Text dimColor>↑/↓ select{q.multiSelect ? " · space tick" : ""} · enter confirm · esc dismiss</Text>
    </Box>
  );
}
