export type Rule =
  | { kind: "every"; ms: number }
  | { kind: "daily"; h: number; m: number }
  | { kind: "weekdays"; h: number; m: number }
  | { kind: "weekly"; dow: number; h: number; m: number }
  | { kind: "once"; at: number };

export const MIN_INTERVAL_MS = 5 * 60_000;
const EXAMPLES = 'Examples: "every 30m", "every 2h", "every 1d", "daily 09:00", "weekdays 09:00", "weekly mon 09:00", "once 2026-12-24T09:00".';
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const fail = (why: string): never => { throw new Error(`${why}. ${EXAMPLES}`); };
const pad = (n: number) => String(n).padStart(2, "0");

function time(s: string): { h: number; m: number } {
  const t = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!t || +t[1]! > 23 || +t[2]! > 59) return fail(`"${s}" is not a time of day (use 24-hour HH:MM)`);
  return { h: +t[1]!, m: +t[2]! };
}

export function parseRule(text: string): Rule {
  const s = text.trim().toLowerCase().replace(/\s+/g, " ");
  let m: RegExpExecArray | null;
  if ((m = /^every (\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/.exec(s))) {
    const n = +m[1]!;
    const unit = m[2]![0]!;
    const ms = n * (unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
    if (!n || ms < MIN_INTERVAL_MS) fail("the shortest interval is 5 minutes");
    return { kind: "every", ms };
  }
  if ((m = /^(daily|weekdays) (\S+)$/.exec(s))) return { kind: m[1] as "daily" | "weekdays", ...time(m[2]!) };
  if ((m = /^weekly (\w+) (\S+)$/.exec(s))) {
    const dow = DAYS.findIndex((d, i) => m![1] === d || m![1] === DAY_NAMES[i]!.toLowerCase());
    if (dow < 0) fail(`"${m[1]}" is not a weekday (use mon, tue, wed, thu, fri, sat or sun)`);
    return { kind: "weekly", dow, ...time(m[2]!) };
  }
  if ((m = /^once (\d{4})-(\d{2})-(\d{2})t(\d{2}):(\d{2})$/.exec(s))) {
    const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
    const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
    // Round-trip catches 2026-02-30 and 25:00; a DST gap hour is shifted by Date, which is fine.
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || h > 23 || mi > 59) fail(`"${text.trim()}" is not a real date and time`);
    return { kind: "once", at: dt.getTime() };
  }
  return fail(`cannot read the schedule "${text.trim()}"`);
}

/** Next run strictly after `fromMs`, in local time; null when a "once" rule is over. */
export function nextRun(rule: Rule, fromMs: number): number | null {
  if (rule.kind === "every") return fromMs + rule.ms;
  if (rule.kind === "once") return rule.at > fromMs ? rule.at : null;
  const from = new Date(fromMs);
  // Walk calendar days with Date fields (never +24h) so DST shifts keep the wall-clock time.
  for (let i = 0; i < 15; i++) {
    const c = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, rule.h, rule.m, 0, 0);
    const dow = c.getDay();
    const ok = rule.kind === "daily" || (rule.kind === "weekdays" ? dow >= 1 && dow <= 5 : dow === rule.dow);
    if (ok && c.getTime() > fromMs) return c.getTime();
  }
  return null;
}

export function describeRule(rule: Rule): string {
  const at = (r: { h: number; m: number }) => `${pad(r.h)}:${pad(r.m)}`;
  switch (rule.kind) {
    case "every": {
      const min = rule.ms / 60_000;
      if (min % 1440 === 0) return `every ${min / 1440} day${min === 1440 ? "" : "s"}`;
      if (min % 60 === 0) return `every ${min / 60} hour${min === 60 ? "" : "s"}`;
      return `every ${min} minutes`;
    }
    case "daily": return `daily at ${at(rule)}`;
    case "weekdays": return `weekdays (Mon-Fri) at ${at(rule)}`;
    case "weekly": return `every ${DAY_NAMES[rule.dow]} at ${at(rule)}`;
    case "once": { const d = new Date(rule.at); return `once on ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} at ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  }
}
