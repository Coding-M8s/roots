import { expect, test } from "bun:test";
import type { EventRow, MessageRow } from "../../src/storage/repositories.ts";
import { recentToolOutputs } from "../../src/cli/toolDisplay.ts";

test("saved output cannot send terminal controls or pick up another turn's tool text", () => {
  const row = { id: "row", turnId: "second", role: "tool", content: "read\x1b]9;alert\x07 (completed)", metaJson: '{"toolCallId":"same"}' } as MessageRow;
  const event = (turnId: string, output: string) => ({
    turnId, type: "tool.completed", payloadJson: JSON.stringify({ toolCallId: "same", output }),
  }) as EventRow;
  const actual = recentToolOutputs([row], [
    event("first", "other turn"),
    event("second", "line 1\r\n\x1b[31mline 2\x1b[0m\x9d\x07"),
  ]);
  expect(actual).toEqual([{ id: "row", title: "read (completed)", text: "line 1\nline 2" }]);
});
