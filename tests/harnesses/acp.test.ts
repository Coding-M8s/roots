import { describe, expect, test } from "bun:test";
import { AcpAdapter } from "../../src/harnesses/acp/adapter.ts";
import { checkAuthAllowed } from "../../src/core/compliance.ts";
import { cursorApiKeyMismatch } from "../../src/harnesses/cursor/index.ts";
import { mapPermissionOptions, mapToolKind, UpdateMapper, extractModels } from "../../src/harnesses/acp/client.ts";
import type { AgentInstanceConfig } from "../../src/core/types.ts";
import { collect, fakeAcpAgent, memCtx } from "./helpers.ts";

const inst: AgentInstanceConfig = { id: "cur", driverId: "cursor", displayName: "Cursor", authMethodId: "cursor_login", executable: "/bin/sh" };

function adapterFor(fake: ReturnType<typeof fakeAcpAgent>, instance = inst) {
  return new AcpAdapter({
    driverId: instance.driverId,
    instance,
    ctx: memCtx(),
    executables: ["/bin/sh"],
    command: (exe) => ({ command: exe, args: [] }),
    buildEnv: () => ({}),
    transportFactory: () => fake.transport,
  });
}
const session = { rootsSessionId: "rs", instanceId: "cur", nativeSessionId: "sess-1", cwd: "/tmp" };

describe("ACP update mapping", () => {
  test("message / thought / plan chunks", () => {
    const m = new UpdateMapper("t1");
    const a = m.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hel" } });
    const b = m.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
    expect(a[0].body).toMatchObject({ type: "message.delta", text: "hel" });
    expect((a[0].body as any).messageId).toBe((b[0].body as any).messageId);
    expect(m.map({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } })[0].body).toEqual({ type: "reasoning.status", text: "hm" });
    expect(m.map({ sessionUpdate: "plan", entries: [{ content: "do x", status: "pending" }] })[0].body.type).toBe("reasoning.status");
    expect(m.map({ sessionUpdate: "current_mode_update", currentModeId: "x" })).toEqual([]);
    expect(m.map({ sessionUpdate: "available_commands_update", availableCommands: [] })).toEqual([]);
    const fin = m.finish();
    expect(fin[0].body).toMatchObject({ type: "message.completed", text: "hello" });
  });

  test("tool call lifecycle with locations -> files", () => {
    const m = new UpdateMapper("t1");
    const s = m.map({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read a.ts", kind: "read", status: "pending", locations: [{ path: "/p/a.ts" }], rawInput: { path: "/p/a.ts" } });
    expect(s[0].body).toMatchObject({ type: "tool.started", toolCallId: "c1", kind: "read", title: "Read a.ts" });
    expect(s[0].meta).toMatchObject({ toolCallId: "c1" });
    const u = m.map({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress" });
    expect(u[0].body).toMatchObject({ type: "tool.updated", status: "running" });
    const d = m.map({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }], locations: [{ path: "/p/b.ts" }] });
    expect(d[0].body).toMatchObject({ type: "tool.completed", status: "completed", output: "ok", files: ["/p/a.ts", "/p/b.ts"] });
  });

  test("update for unknown tool synthesizes tool.started; failed maps to failed", () => {
    const m = new UpdateMapper("t1");
    const r = m.map({ sessionUpdate: "tool_call_update", toolCallId: "z", status: "failed", title: "boom" });
    expect(r.map((e) => e.body.type)).toEqual(["tool.started", "tool.completed"]);
    expect(r[1].body).toMatchObject({ status: "failed" });
  });

  test("kind mapping", () => {
    expect(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"].map(mapToolKind)).toEqual([
      "read", "edit", "edit", "edit", "search", "execute", "think", "fetch", "other", "other",
    ]);
  });

  test("permission option mapping fails closed", () => {
    const o = mapPermissionOptions([
      { optionId: "a", name: "A", kind: "allow_once" },
      { optionId: "b", name: "B", kind: "allow_always" },
      { optionId: "c", name: "C", kind: "reject_once" },
      { optionId: "d", name: "D", kind: "reject_always" },
      { optionId: "e", name: "E", kind: "weird" },
    ]);
    // unknown kinds map to "cancel": never allow, never auto-selected as a deny either.
    expect(o.map((x) => x.decision)).toEqual(["allow_once", "allow_always", "deny", "deny", "cancel"]);
    expect(o[0].id).toBe("a");
  });

  test("model discovery from configOptions and models", () => {
    const a = extractModels({ configOptions: [{ id: "model", type: "select", category: "model", currentValue: "x", options: [{ value: "x", name: "X" }, { group: "g", name: "G", options: [{ value: "y", name: "Y" }] }] }] });
    expect(a.models.map((m) => m.id)).toEqual(["x", "y"]);
    expect(a.modelControl).toEqual({ kind: "config", configId: "model" });
    const b = extractModels({ models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M" }] } });
    expect(b.modelControl).toEqual({ kind: "set_model" });
    expect(extractModels({}).models).toEqual([]);
  });
});

describe("ACP adapter over fake agent", () => {
  test("streams events, handoff context is prepended, envelopes complete", async () => {
    const fake = fakeAcpAgent((a, h) => {
      a.onRequest("session/prompt", async (c: any) => {
        h.received.push({ method: "session/prompt", params: c.params });
        await c.client.notify("session/update", { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" } } });
        return { stopReason: "end_turn" };
      });
    });
    const ad = adapterFor(fake);
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "ping", handoffContext: "CTX" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "message.delta", "message.completed", "turn.completed"]);
    for (const e of events) {
      expect(e).toMatchObject({ rootsSessionId: "rs", instanceId: "cur", nativeSessionId: "sess-1", turnId: "t1" });
      expect(typeof e.ts).toBe("number");
    }
    const prompt = fake.received.find((r) => r.method === "session/prompt")!;
    expect(prompt.params.prompt).toEqual([{ type: "text", text: "CTX\n\n---\n\nping" }]);
    await ad.dispose();
    expect(fake.killed()).toBe(true);
  });

  test("permission round trip: requested -> respondToPermission -> agent sees selected option", async () => {
    let outcome: any;
    const fake = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async (c: any) => {
        const r: any = await c.client.request("session/request_permission", {
          sessionId: "sess-1",
          toolCall: { toolCallId: "tc9", title: "rm -rf x", kind: "execute" },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        });
        outcome = r.outcome;
        return { stopReason: "end_turn" };
      });
    });
    const ad = adapterFor(fake);
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") {
        expect(e.toolCallId).toBe("tc9");
        expect(e.options.map((o) => [o.id, o.decision])).toEqual([["yes", "allow_once"], ["no", "deny"]]);
        await ad.respondToPermission!(e.requestId, "no");
      }
    });
    expect(outcome).toEqual({ outcome: "selected", optionId: "no" });
    expect(events.find((e) => e.type === "permission.resolved")).toMatchObject({ decision: "deny", optionId: "no" });
    expect(events.at(-1)!.type).toBe("turn.completed");
  });

  test("unknown option id is treated as cancelled, never approved", async () => {
    let outcome: any;
    const fake = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async (c: any) => {
        outcome = ((await c.client.request("session/request_permission", {
          sessionId: "sess-1",
          toolCall: { toolCallId: "t" },
          options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
        })) as any).outcome;
        return { stopReason: "end_turn" };
      });
    });
    const ad = adapterFor(fake);
    await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type === "permission.requested") await ad.respondToPermission!(e.requestId, "bogus");
    });
    expect(outcome).toEqual({ outcome: "cancelled" });
  });

  test("abort sends session/cancel, pending permission cancelled, yields execution.cancelled", async () => {
    let outcome: any;
    let cancelled = false;
    const fake = fakeAcpAgent((a) => {
      a.onNotification("session/cancel", () => {
        cancelled = true;
      });
      a.onRequest("session/prompt", async (c: any) => {
        outcome = ((await c.client.request("session/request_permission", {
          sessionId: "sess-1",
          toolCall: { toolCallId: "t" },
          options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
        })) as any).outcome;
        return { stopReason: "cancelled" };
      });
    });
    const ad = adapterFor(fake);
    const ac = new AbortController();
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, ac.signal), (e) => {
      if (e.type === "permission.requested") ac.abort();
    });
    expect(events.at(-1)!.type).toBe("execution.cancelled");
    expect(events.filter((e) => ["turn.completed", "execution.error", "execution.cancelled"].includes(e.type))).toHaveLength(1);
    expect(outcome).toEqual({ outcome: "cancelled" });
    expect(cancelled).toBe(true);
  });

  test("child exit mid-turn becomes execution.error", async () => {
    const fake = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", () => new Promise(() => {}));
    });
    const ad = adapterFor(fake);
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type === "turn.started") setTimeout(() => fake.exit(3), 50);
    });
    expect(events.at(-1)).toMatchObject({ type: "execution.error" });
    expect((events.at(-1) as any).message).toContain("exited with code 3");
  });

  test("blocked auth method never spawns and reports blockedReason", async () => {
    let spawned = false;
    const blocked: AgentInstanceConfig = { id: "g", driverId: "grok", displayName: "G", authMethodId: "grok_login", executable: "/bin/sh" };
    const ad = new AcpAdapter({
      driverId: "grok",
      instance: blocked,
      ctx: memCtx(),
      executables: ["/bin/sh"],
      command: (exe) => ({ command: exe, args: [] }),
      buildEnv: () => ({}),
      transportFactory: () => {
        spawned = true;
        throw new Error("should not spawn");
      },
    });
    const st = await ad.getAuthStatus();
    expect(st.ready).toBe(false);
    expect(st.blockedReason).toContain("off by default");
    const events = await collect(ad.execute({ ...session, instanceId: "g" }, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "execution.error"]);
    expect(spawned).toBe(false);
  });

  test("key method readiness follows secret presence; secret never in argv", async () => {
    const i: AgentInstanceConfig = { id: "c2", driverId: "cursor", displayName: "C", authMethodId: "cursor_api_key", executable: "/bin/sh" };
    const mk = (secrets: Record<string, string>) =>
      new AcpAdapter({ driverId: "cursor", instance: i, ctx: memCtx(secrets), executables: ["/bin/sh"], command: (e) => ({ command: e, args: ["acp"] }), buildEnv: () => ({}) });
    expect((await mk({}).getAuthStatus()).ready).toBe(false);
    const ok = await mk({ CURSOR_API_KEY: "sekret" }).getAuthStatus();
    expect(ok.ready).toBe(true);
    expect(JSON.stringify(ok)).not.toContain("sekret");
  });

  test("resumeSession drains replay; requires loadSession", async () => {
    const mk = (loadSession: boolean) =>
      fakeAcpAgent(
        (a) => {
          a.onRequest("session/load", async (c: any) => {
            await c.client.notify("session/update", { sessionId: c.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD" } } });
            return {};
          });
          a.onRequest("session/prompt", async (c: any) => {
            await c.client.notify("session/update", { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NEW" } } });
            return { stopReason: "end_turn" };
          });
        },
        { loadSession },
      );
    const f1 = mk(true);
    const ad = adapterFor(f1);
    const s = await ad.resumeSession!("sess-1", { rootsSessionId: "rs", cwd: "/tmp" });
    const events = await collect(ad.execute(s, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(events.filter((e) => e.type === "message.delta").map((e: any) => e.text)).toEqual(["NEW"]);
    const ad2 = adapterFor(mk(false));
    await expect(ad2.resumeSession!("sess-1", { rootsSessionId: "rs", cwd: "/tmp" })).rejects.toThrow(/loadSession/);
  });

  test("model discovery and setModel via set_model", async () => {
    let set: any;
    const fake = fakeAcpAgent(
      (a) => {
        a.onRequest("session/set_model", (p: unknown) => p as any, (c: any) => {
          set = c.params;
          return {};
        });
      },
      { models: true },
    );
    const ad = adapterFor(fake);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp", modelId: "m2" });
    expect(set).toMatchObject({ sessionId: "sess-1", modelId: "m2" });
    expect(s.modelId).toBe("m2");
    expect((await ad.listModels()).map((m) => m.id)).toEqual(["m1", "m2"]);
  });
});

describe("ACP hardening", () => {
  const mk = (fake: ReturnType<typeof fakeAcpAgent>, extra: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {}, instance = inst) =>
    new AcpAdapter({
      driverId: instance.driverId,
      instance,
      ctx: memCtx({ CURSOR_API_KEY: "k" }),
      executables: ["/bin/sh"],
      command: (exe) => ({ command: exe, args: [] }),
      buildEnv: () => ({}),
      transportFactory: () => fake.transport,
      ...extra,
    });

  test("listModels never creates a session; uses CLI listing, then cache; detect/capabilities do not spawn", async () => {
    let spawned = 0;
    const fake = fakeAcpAgent(() => {}, { models: true });
    const ad = mk(fake, {
      transportFactory: () => {
        spawned++;
        return fake.transport;
      },
      cliModels: async () => [{ id: "cli-1", displayName: "CLI 1" }],
    });
    expect((await ad.getCapabilities()).modelSwitch).toBe(false);
    expect((await ad.listModels()).map((m) => m.id)).toEqual(["cli-1"]);
    expect(spawned).toBe(0);
    expect(fake.received.some((r) => r.method === "session/new")).toBe(false);
    // Without a CLI listing and without a real session: empty, still no session/new.
    const f2 = fakeAcpAgent(() => {}, { models: true });
    expect(await mk(f2).listModels()).toEqual([]);
    expect(f2.received.length).toBe(0);
    // After a real session, models come from that session.
    const f3 = fakeAcpAgent(() => {}, { models: true });
    const a3 = mk(f3);
    await a3.createSession({ rootsSessionId: "rs", cwd: "/tmp" });
    expect((await a3.listModels()).map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(f3.received.filter((r) => r.method === "session/new")).toHaveLength(1);
  });

  test("cancel: agent ignores session/cancel -> child killed after timeout, execution.cancelled", async () => {
    const fake = fakeAcpAgent((a) => {
      a.onNotification("session/cancel", () => {});
      a.onRequest("session/prompt", () => new Promise(() => {}));
    });
    const ad = mk(fake, { cancelTimeoutMs: 60 });
    const ac = new AbortController();
    const t0 = Date.now();
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, ac.signal), (e) => {
      if (e.type === "turn.started") setTimeout(() => ac.abort(), 20);
    });
    expect(events.at(-1)!.type).toBe("execution.cancelled");
    expect(events.filter((e) => ["turn.completed", "execution.error", "execution.cancelled"].includes(e.type))).toHaveLength(1);
    expect(fake.killed()).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("cancel() via adapter API also force-kills", async () => {
    const fake = fakeAcpAgent((a) => {
      a.onNotification("session/cancel", () => {});
      a.onRequest("session/prompt", () => new Promise(() => {}));
    });
    const ad = mk(fake, { cancelTimeoutMs: 60 });
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, new AbortController().signal), (e) => {
      if (e.type === "turn.started") setTimeout(() => void ad.cancel(session), 20);
    });
    expect(events.at(-1)!.type).toBe("execution.cancelled");
    expect(fake.killed()).toBe(true);
  });

  test("permission cancel sentinel / cancelPermission answer outcome cancelled", async () => {
    const outcomes: any[] = [];
    const fake = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async (c: any) => {
        for (const options of [
          [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
          [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
        ]) {
          outcomes.push(((await c.client.request("session/request_permission", { sessionId: "sess-1", toolCall: { toolCallId: "t" }, options })) as any).outcome);
        }
        return { stopReason: "end_turn" };
      });
    });
    const ad = mk(fake);
    let n = 0;
    const events = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, new AbortController().signal), async (e) => {
      if (e.type !== "permission.requested") return;
      n++;
      if (n === 1) await ad.respondToPermission!(e.requestId, "__cancel__");
      else await (ad as any).cancelPermission(e.requestId);
    });
    // (Unknown ACP kinds map to decision "cancel" - see "permission option mapping" - and the SDK schema
    // rejects them on the wire; either way they are never selected.)
    expect(outcomes).toEqual([{ outcome: "cancelled" }, { outcome: "cancelled" }]);
    expect(events.filter((e) => e.type === "permission.resolved").map((e: any) => e.decision)).toEqual(["cancel", "cancel"]);
  });

  test("generic ACP: Claude wrappers are restricted (executable/args), opt-in cannot enable them", () => {
    const base: AgentInstanceConfig = { id: "g", driverId: "acp", displayName: "G", authMethodId: "acp_agent_managed", optedInAuthMethods: ["acp_agent_managed"] };
    expect(checkAuthAllowed({ ...base, executable: "/usr/bin/foo" }).allowed).toBe(true);
    for (const exe of ["claude-code-acp", "/opt/bin/claude-agent-acp", "@zed-industries/claude-code-acp"]) {
      const g = checkAuthAllowed({ ...base, executable: exe });
      expect(g.allowed).toBe(false);
      expect((g as any).reason).toContain("Claude");
      expect((g as any).method.compliance).toBe("restricted");
    }
    expect(checkAuthAllowed({ ...base, executable: "npx", args: ["-y", "@zed-industries/claude-code-acp"] }).allowed).toBe(false);
    // a project path containing "claude" is not a wrapper
    expect(checkAuthAllowed({ ...base, executable: "/home/u/claude-projects/bin/agent" }).allowed).toBe(true);
  });

  test("generic ACP: initialize agentInfo.name matching /claude/i is refused and child killed", async () => {
    const fake = fakeAcpAgent(() => {}, { agentInfo: { name: "claude-code-acp" } });
    const i: AgentInstanceConfig = { id: "g", driverId: "acp", displayName: "G", authMethodId: "acp_agent_managed", optedInAuthMethods: ["acp_agent_managed"], executable: "/bin/sh" };
    const ad = mk(fake, {}, i);
    const events = await collect(ad.execute(session, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "execution.error"]);
    expect((events[1] as any).message).toContain("claude-code-acp");
    expect(fake.received.some((r) => r.method === "session/new")).toBe(false);
    expect(fake.killed()).toBe(true);
  });

  test("cursor_api_key: stored-login ambiguity refuses (no fallback); verifyAuth failure kills child", async () => {
    expect(cursorApiKeyMismatch("✓ Logged in as a@b.c\nTeam: X")).toContain("stored login");
    expect(cursorApiKeyMismatch("Not logged in")).toBeNull();
    expect(cursorApiKeyMismatch("Authenticated with API key")).toBeNull();
    const i: AgentInstanceConfig = { id: "c2", driverId: "cursor", displayName: "C", authMethodId: "cursor_api_key", executable: "/bin/sh" };
    const fake = fakeAcpAgent(() => {});
    const ad = mk(fake, { verifyAuth: async () => cursorApiKeyMismatch("Logged in as x") }, i);
    const events = await collect(ad.execute(session, { turnId: "t", prompt: "x" }, new AbortController().signal));
    expect(events.map((e) => e.type)).toEqual(["turn.started", "execution.error"]);
    expect(fake.killed()).toBe(true);
    expect(fake.received.some((r) => r.method === "session/new")).toBe(false);
    const st = await mk(fakeAcpAgent(() => {}), { verifyAuth: async () => "ambiguous" }, i).getAuthStatus();
    expect(st).toMatchObject({ ready: false, detail: "ambiguous" });
  });
});
