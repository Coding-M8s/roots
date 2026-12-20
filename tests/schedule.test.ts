import { describe, expect, test } from "bun:test";
import { describeRule, nextRun, parseRule } from "../src/core/schedule.ts";

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe("parseRule", () => {
  test("accepts every form", () => {
    expect(parseRule("every 30m")).toEqual({ kind: "every", ms: 30 * 60_000 });
    expect(parseRule(" Every 2h ")).toEqual({ kind: "every", ms: 2 * 3_600_000 });
    expect(parseRule("every 1d")).toEqual({ kind: "every", ms: 86_400_000 });
    expect(parseRule("daily 09:00")).toEqual({ kind: "daily", h: 9, m: 0 });
    expect(parseRule("weekdays 9:30")).toEqual({ kind: "weekdays", h: 9, m: 30 });
    expect(parseRule("weekly mon 09:00")).toEqual({ kind: "weekly", dow: 1, h: 9, m: 0 });
    expect(parseRule("weekly Sunday 23:59")).toEqual({ kind: "weekly", dow: 0, h: 23, m: 59 });
    expect(parseRule("once 2026-12-24T09:00")).toEqual({ kind: "once", at: at(2026, 12, 24, 9) });
  });
  test("rejects bad input with an example", () => {
    for (const bad of ["every 4m", "every 0h", "daily 25:00", "daily 9", "weekly funday 09:00", "once 2026-02-30T09:00", "once 2026-12-24 09:00", "hourly", ""]) {
      expect(() => parseRule(bad)).toThrow(/Examples:/);
    }
    expect(() => parseRule("every 4m")).toThrow("5 minutes");
    expect(parseRule("every 5m")).toEqual({ kind: "every", ms: 300_000 });
  });
});

describe("nextRun", () => {
  test("every adds the interval", () => expect(nextRun(parseRule("every 30m"), 1000)).toBe(1000 + 30 * 60_000));
  test("daily rolls to tomorrow once the time has passed, and is strictly after from", () => {
    const r = parseRule("daily 09:00");
    expect(nextRun(r, at(2026, 3, 10, 8, 0))).toBe(at(2026, 3, 10, 9));
    expect(nextRun(r, at(2026, 3, 10, 9, 0))).toBe(at(2026, 3, 11, 9));
    expect(nextRun(r, at(2026, 12, 31, 10))).toBe(at(2027, 1, 1, 9));
  });
  test("weekdays skip the weekend; weekly picks the day", () => {
    const fri = at(2026, 12, 18, 10); // Friday
    expect(new Date(nextRun(parseRule("weekdays 09:00"), fri)!).getDay()).toBe(1);
    const w = nextRun(parseRule("weekly wed 09:00"), fri)!;
    expect([new Date(w).getDay(), new Date(w).getDate()]).toEqual([3, 23]);
  });
  test("once ends", () => {
    const r = parseRule("once 2026-12-24T09:00");
    expect(nextRun(r, at(2026, 12, 1))).toBe(at(2026, 12, 24, 9));
    expect(nextRun(r, at(2026, 12, 24, 9))).toBeNull();
    expect(nextRun(r, at(2027, 1, 1))).toBeNull();
  });
  test("wall-clock time holds across every day of a year (DST safe)", () => {
    const r = parseRule("daily 09:00");
    let t = at(2026, 1, 1, 12);
    for (let i = 0; i < 400; i++) {
      t = nextRun(r, t)!;
      const d = new Date(t);
      expect([d.getHours(), d.getMinutes()]).toEqual([9, 0]);
    }
  });
});

test("describeRule", () => {
  expect(describeRule(parseRule("every 30m"))).toBe("every 30 minutes");
  expect(describeRule(parseRule("every 1h"))).toBe("every 1 hour");
  expect(describeRule(parseRule("every 2d"))).toBe("every 2 days");
  expect(describeRule(parseRule("daily 9:05"))).toBe("daily at 09:05");
  expect(describeRule(parseRule("weekdays 09:00"))).toBe("weekdays (Mon-Fri) at 09:00");
  expect(describeRule(parseRule("weekly mon 09:00"))).toBe("every Monday at 09:00");
  expect(describeRule(parseRule("once 2026-12-24T09:00"))).toBe("once on 2026-12-24 at 09:00");
});
