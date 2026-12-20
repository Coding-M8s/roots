import { describe, expect, test } from "bun:test";
import { MockAdapter } from "../../src/core/testing/mock-adapter.ts";
import { collect } from "./helpers.ts";

const sess = { rootsSessionId: "rs", instanceId: "m", nativeSessionId: "n", cwd: "/w" };

describe("mock adapter scripting", () => {
  test("capabilities follow options; defaults stay minimal", async () => {
    expect(await new MockAdapter("m").getCapabilities()).toMatchObject({ images: false });
    const c = await new MockAdapter("m", { steer: true, compact: true, images: true, accessLevels: ["ask", "full"], accessEnforcedBy: "roots" }).getCapabilities();
    expect(c).toMatchObject({ steer: true, compact: true, images: true, accessLevels: ["ask", "full"], accessEnforcedBy: "roots" });
  });

  test("requests are exposed: attachments, access, rawCommand; session options recorded", async () => {
    const a = new MockAdapter("m");
    await a.createSession({ rootsSessionId: "rs", cwd: "/w", access: "edits", mcpServers: [{ name: "x", command: "c", args: [], env: {} }] });
    await collect(a.execute(sess, { turnId: "t", prompt: "/compact", rawCommand: true, access: "full", attachments: [{ path: "/p.png", kind: "image" }] }, new AbortController().signal));
    expect(a.received[0]).toMatchObject({ rawCommand: true, access: "full", attachments: [{ path: "/p.png", kind: "image" }] });
    expect(a.sessionOptions[0]).toMatchObject({ access: "edits" });
  });

  test("scripted question waits for the answer; dismissal reports answered false", async () => {
    const q = { questions: [{ id: "a", text: "Q?", options: [{ label: "x" }] }] };
    for (const [answer, answered] of [[{ a: ["x"] }, true], [null, false]] as [Record<string, string[]> | null, boolean][]) {
      const a = new MockAdapter("m", { script: { question: q, deltas: ["ok"] } });
      const evs = await collect(a.execute(sess, { turnId: "t", prompt: "p" }, new AbortController().signal), async (e) => {
        if (e.type === "question.requested") await a.answerQuestion(e.requestId, answer);
      });
      expect(evs.find((e) => e.type === "question.resolved")).toMatchObject({ answered });
      expect(a.questionAnswers[0]!.answers).toEqual(answer);
      expect(evs.at(-1)!.type).toBe("turn.completed");
    }
  });

  test("steer records text, only while a turn runs and only with the capability", async () => {
    const a = new MockAdapter("m", { steer: true, script: { waitForSteer: true, deltas: ["x"] } });
    expect(await a.steer(sess, "early")).toBe(false);
    const p = collect(a.execute(sess, { turnId: "t", prompt: "p" }, new AbortController().signal));
    await new Promise((r) => setTimeout(r, 10));
    expect(await a.steer(sess, "more", [{ path: "/f", kind: "file" }])).toBe(true);
    expect((await p).at(-1)!.type).toBe("turn.completed");
    expect(a.steered).toEqual([{ text: "more", attachments: [{ path: "/f", kind: "file" }] }]);
    expect(await new MockAdapter("m2").steer(sess, "x")).toBe(false);
  });

  test("usage with the new fields, listCommands, permission toolKind/paths", async () => {
    const a = new MockAdapter("m", { commands: [{ name: "lint", kind: "skill" }], script: { usage: { inputTokens: 1, cachedInputTokens: 2, contextTokens: 3, contextWindow: 4, costUsd: 0.1 }, permission: { title: "p", toolKind: "edit", paths: ["/w/a"] } } });
    expect(await a.listCommands("/w")).toEqual([{ name: "lint", kind: "skill" }]);
    const evs = await collect(a.execute(sess, { turnId: "t", prompt: "p" }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") await a.respondToPermission(e.requestId, "allow");
    });
    expect(evs.find((e) => e.type === "usage.updated")).toMatchObject({ cachedInputTokens: 2, contextTokens: 3, contextWindow: 4, costUsd: 0.1 });
    expect(evs.find((e) => e.type === "permission.requested")).toMatchObject({ toolKind: "edit", paths: ["/w/a"] });
  });
});
