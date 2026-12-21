import { expect, test } from "bun:test";
import { changeBinding, keyLabel, readBindings } from "../../src/cli/keyBindings.ts";

test("config cannot shadow stop, exit, or permission keys", () => {
  expect(() => changeBinding({}, "interrupt", "ctrl+r")).toThrow("fixed");
  expect(() => changeBinding({}, "exit", "ctrl+r")).toThrow("fixed");
  expect(() => changeBinding({}, "edit-prompt", "ctrl+c")).toThrow("cancel-or-exit");
  expect(() => changeBinding({}, "edit-prompt", "ctrl+d")).toThrow("exit");
  expect(() => changeBinding({}, "edit-prompt", "ctrl+m")).toThrow("send");
  const keys = readBindings({ interrupt: "ctrl+r", exit: "ctrl+l", accept: "alt+a", "edit-prompt": "ctrl+c" });
  expect(keys).toEqual({});
  expect(keyLabel("composer", "interrupt", keys)).toBe("Esc");
  expect(keyLabel("permission", "accept", keys)).toBe("Enter");
  expect(keyLabel("permission", "close", keys)).toBe("Esc");
});
