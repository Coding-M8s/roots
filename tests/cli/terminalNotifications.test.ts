import { expect, test } from "bun:test";
import { TerminalNotifications } from "../../src/cli/terminalNotifications.ts";

test("only cleaned session titles and fixed notices reach the terminal", () => {
  const writes: string[] = [];
  const terminal = new TerminalNotifications((text) => writes.push(text), { TERM_PROGRAM: "iTerm.app" });
  terminal.start();
  terminal.title("Waiting", "Session\x1b]9;injected\x07\r\n\x9d\u202e");
  terminal.notice("waiting", "on");
  terminal.close();
  expect(writes[0]).toBe("\x1b[22;2t\x1b[?1004h");
  expect(writes[1]).toMatch(/^\x1b\]2;Roots · Waiting · Session[^\x00-\x1f\x7f-\x9f\u202e]*\x1b\\$/u);
  expect(writes[2]).toBe("\x1b]9;Roots · Agent needs an answer\x1b\\");
  expect(writes[3]).toBe("\x1b[?1004l\x1b]2;\x1b\\\x1b[23;2t");
});

test("focus reporting ignores bracketed paste and handles split reports", () => {
  const writes: string[] = [];
  const terminal = new TerminalNotifications((text) => writes.push(text), { TERM: "xterm-kitty" });
  terminal.start();
  terminal.input("\x1b[");
  terminal.input("I");
  terminal.input("\x1b[200~\x1b[O\x1b[201~");
  terminal.notice("failed", "on");
  expect(writes).toHaveLength(1);
  terminal.input("\x1b[O");
  terminal.notice("finished", "off");
  terminal.notice("finished", "bell");
  terminal.notice("finished", "on");
  expect(writes.slice(1)).toEqual(["\x07", "\x1b]99;;Roots · Agent finished\x1b\\"]);
});
