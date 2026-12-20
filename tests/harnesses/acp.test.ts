import { describe, expect, test } from "bun:test";
import { AcpAdapter } from "../../src/harnesses/acp/adapter.ts";
import { AUTH_METHODS, checkAuthAllowed, defaultAuthMethodId } from "../../src/core/compliance.ts";
import { createCursorAdapter, cursorApiKeyMismatch, cursorDriver } from "../../src/harnesses/cursor/index.ts";
import { createGrokAdapter, grokDriver } from "../../src/harnesses/grok/index.ts";
import { acpMcpServers, mapPermissionOptions, mapToolKind, UpdateMapper, extractModels } from "../../src/harnesses/acp/client.ts";
import type { AgentInstanceConfig } from "../../src/core/types.ts";
import { writeFileSync } from "node:fs";
import { collect, fakeAcpAgent, memCtx } from "./helpers.ts";
import { fakeAuthAgent } from "./authFake.ts";

const inst: AgentInstanceConfig = { id: "cur", driverId: "cursor", displayName: "Cursor", authMethodId: "cursor_login", optedInAuthMethods: ["cursor_login"], executable: "/bin/sh" };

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

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const newOpts = { rootsSessionId: "rs", cwd: "/tmp" };

describe("ACP isSessionLive", () => {
  test("true only for ids this live process created or loaded; false after exit or dispose", async () => {
    const fake = fakeAcpAgent(() => {}, { loadSession: true });
    const ad = adapterFor(fake);
    expect(ad.isSessionLive(session)).toBe(false); // nothing connected yet
    const s = await ad.createSession(newOpts);
    expect(ad.isSessionLive(s)).toBe(true);
    expect(ad.isSessionLive({ ...s, nativeSessionId: "other" })).toBe(false);
    const loaded = await ad.resumeSession!("sess-9", newOpts);
    expect(ad.isSessionLive(loaded)).toBe(true);
    fake.exit(2);
    await tick();
    expect(ad.isSessionLive(s)).toBe(false);
    expect(ad.isSessionLive(loaded)).toBe(false);
  });

  test("false after dispose", async () => {
    const ad = adapterFor(fakeAcpAgent(() => {}));
    const s = await ad.createSession(newOpts);
    expect(ad.isSessionLive(s)).toBe(true);
    await ad.dispose();
    expect(ad.isSessionLive(s)).toBe(false);
  });
});

describe("ACP authenticate options", () => {
  const mkAuth = (advertised: string[], acpAuthMethodId: ConstructorParameters<typeof AcpAdapter>[0]["acpAuthMethodId"]) => {
    const fake = fakeAuthAgent(advertised);
    const ad = new AcpAdapter({
      driverId: "cursor", instance: inst, ctx: memCtx(), executables: ["/bin/sh"],
      command: (exe) => ({ command: exe, args: [] }), buildEnv: () => ({}), acpAuthMethodId, transportFactory: () => fake.transport,
    });
    return { fake, ad };
  };

  test("a plain id is called only when advertised (today's default)", async () => {
    const a = mkAuth(["w"], () => "w");
    await a.ad.createSession(newOpts);
    expect(a.fake.auth).toEqual([{ methodId: "w" }]);
    const b = mkAuth(["other"], () => "w");
    await b.ad.createSession(newOpts);
    expect(b.fake.auth).toEqual([]);
  });

  test('ifMissing "force" calls authenticate anyway and passes _meta', async () => {
    const a = mkAuth([], () => ({ methodId: "w", ifMissing: "force", meta: { headless: true } }));
    await a.ad.createSession(newOpts);
    expect(a.fake.auth).toEqual([{ methodId: "w", _meta: { headless: true } }]);
  });

  test("ifMissing {fail} refuses with the driver's message and kills the child", async () => {
    const a = mkAuth(["x"], () => ({ methodId: "w", ifMissing: { fail: "Not signed in. Run `tool login`." } }));
    await expect(a.ad.createSession(newOpts)).rejects.toThrow("Not signed in. Run `tool login`.");
    expect(a.fake.auth).toEqual([]);
    expect(a.fake.killed()).toBe(true);
  });
});

describe("Grok driver (grok 1.0.116)", () => {
  const keyInst: AgentInstanceConfig = { id: "grok", driverId: "grok", displayName: "G", authMethodId: "xai_api_key", executable: "/bin/sh" };
  const loginInst: AgentInstanceConfig = { id: "grok", driverId: "grok", displayName: "G", authMethodId: "grok_login", optedInAuthMethods: ["grok_login"], executable: "/bin/sh" };
  const ctx = (secrets: Record<string, string> = { XAI_API_KEY: "xai-test" }) => memCtx(secrets, "/tmp/claude-1000/s/173805659935/scratchpad/roots-data");
  const mk = (instance: AgentInstanceConfig, advertised: string[], deps = {}, secrets?: Record<string, string>) => {
    const fake = fakeAuthAgent(advertised);
    let env: Record<string, string | undefined> = {};
    const ad = createGrokAdapter(instance, ctx(secrets), { transportFactory: (spec) => ((env = spec.env), fake.transport) }, deps);
    return { fake, ad, env: () => env };
  };

  test("xai_api_key: authenticates xai.api_key headless when advertised, never grok.com", async () => {
    const t = mk(keyInst, ["grok.com", "xai.api_key"]);
    await t.ad.createSession(newOpts);
    expect(t.fake.auth).toEqual([{ methodId: "xai.api_key", _meta: { headless: true } }]);
  });

  test("xai_api_key: nothing advertised -> no authenticate; grok.com alone is never used", async () => {
    const t = mk(keyInst, ["grok.com"]);
    await t.ad.createSession(newOpts);
    expect(t.fake.auth).toEqual([]);
  });

  test("grok_login: authenticates cached_token headless", async () => {
    const t = mk(loginInst, ["grok.com", "cached_token"]);
    await t.ad.createSession(newOpts);
    expect(t.fake.auth).toEqual([{ methodId: "cached_token", _meta: { headless: true } }]);
  });

  test("grok_login: cached_token not advertised fails with the sign-in message, no browser login", async () => {
    const t = mk(loginInst, ["grok.com"]);
    await expect(t.ad.createSession(newOpts)).rejects.toThrow("Grok is not signed in. Run `grok login` in your terminal.");
    expect(t.fake.auth).toEqual([]);
  });

  test("grok_login loginCheck: `grok models` saying not authenticated means not ready", async () => {
    const t = mk(loginInst, [], { runModels: async () => "Error: not authenticated. Please sign in." });
    expect(await t.ad.getAuthStatus()).toMatchObject({ ready: false, detail: "Grok is not signed in. Run `grok login` in your terminal." });
    const ok = mk(loginInst, [], { runModels: async () => "grok-4 - Grok 4\n" });
    expect((await ok.ad.getAuthStatus()).ready).toBe(true);
  });

  test("xai_api_key mode turns off Claude and Cursor config loading; login mode does not", async () => {
    const names = ["CLAUDE", "CURSOR"].flatMap((p) => ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"].map((k) => `GROK_${p}_${k}_ENABLED`));
    expect(names).toHaveLength(10);
    const t = mk(keyInst, []);
    await t.ad.createSession(newOpts);
    for (const n of names) expect(t.env()[n]).toBe("0");
    expect(t.env().XAI_API_KEY).toBe("xai-test");
    const l = mk(loginInst, ["cached_token"]);
    await l.ad.createSession(newOpts);
    for (const n of names) expect(n in l.env()).toBe(false);
  });

  test("display name", () => {
    expect(grokDriver.displayName).toBe("Grok Build (xAI CLI)");
  });
});

describe("Cursor after the Grok Build rename", () => {
  test("cursor_login is unclear and opt-in; cursor_api_key is the default", () => {
    expect(AUTH_METHODS.cursor.find((m) => m.id === "cursor_login")!.compliance).toBe("unclear");
    expect(AUTH_METHODS.cursor.find((m) => m.id === "cursor_api_key")!.compliance).toBe("permitted");
    expect(defaultAuthMethodId("cursor")).toBe("cursor_api_key");
    expect(cursorDriver.defaultAuthMethodId).toBe("cursor_api_key");
    expect(cursorDriver.displayName).toBe("Grok Build (Cursor)");
    expect(cursorDriver.id).toBe("cursor");
  });

  test("cursor_login not opted in: reason names both commands", () => {
    const g = checkAuthAllowed({ id: "cursor", driverId: "cursor", displayName: "C", authMethodId: "cursor_login" });
    expect(g.allowed).toBe(false);
    const reason = (g as any).reason as string;
    expect(reason).toContain("`roots auth use cursor cursor_login --confirm-billing-change`");
    expect(reason).toContain("`roots auth optin cursor cursor_login`");
    expect(reason.indexOf("auth use")).toBeLessThan(reason.indexOf("auth optin"));
  });

  test("missing CURSOR_API_KEY: status and connect error name both commands; key never printed", async () => {
    const i: AgentInstanceConfig = { id: "cursor", driverId: "cursor", displayName: "C", authMethodId: "cursor_api_key", executable: "/bin/sh" };
    const ad = createCursorAdapter(i, memCtx());
    const st = await ad.getAuthStatus();
    expect(st.ready).toBe(false);
    expect(st.detail).toContain("CURSOR_API_KEY");
    expect(st.detail).toContain("`roots auth use cursor cursor_login --confirm-billing-change`");
    expect(st.detail).toContain("`roots auth optin cursor cursor_login`");
    await expect(ad.createSession(newOpts)).rejects.toThrow("`roots auth optin cursor cursor_login`");
  });
});

describe("ACP access, paths, attachments, commands, usage, elicitation, mcp", () => {
  const run = (ad: AcpAdapter, req: any = {}, onEvent?: (e: any) => any, sess: any = session) => collect(ad.execute(sess, { turnId: "t1", prompt: "x", ...req }, new AbortController().signal), onEvent);
  const ask = (fake: any, tc: any, optionId = "no") => {
    let outcome: any;
    const f = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async (c: any) => {
        if (tc.pre) await c.client.notify("session/update", { sessionId: "sess-1", update: tc.pre });
        outcome = ((await c.client.request("session/request_permission", { sessionId: "sess-1", toolCall: tc.call, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] })) as any).outcome;
        return { stopReason: "end_turn" };
      });
    });
    return { f, outcome: () => outcome };
  };

  test("capabilities: roots enforces ask/edits/full; no steer; compact only when advertised", async () => {
    const fake = fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async (c: any) => {
        await c.client.notify("session/update", { sessionId: "sess-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "/compact", description: "shrink" }, { name: "review", description: "r" }] } });
        return { stopReason: "end_turn" };
      });
    });
    const ad = adapterFor(fake);
    const c0 = await ad.getCapabilities();
    expect(c0).toMatchObject({ accessEnforcedBy: "roots", accessLevels: ["ask", "edits", "full"], steer: false, compact: false });
    expect(await ad.listCommands!("/tmp")).toEqual([]);
    await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" });
    await run(ad);
    expect((await ad.getCapabilities()).compact).toBe(true);
    expect(await ad.listCommands!("/tmp")).toEqual([{ name: "compact", description: "shrink", kind: "command" }, { name: "review", description: "r", kind: "command" }]);
    expect(await ad.listCommands!("/other")).toEqual([]);
  });

  test("permission.requested: toolKind from the request, falling back to the earlier tool_call", async () => {
    const scenario = async (tc: any) => {
      const x = ask(null, tc);
      const ad = adapterFor(x.f);
      const evs = await run(ad, {}, async (e) => { if (e.type === "permission.requested") await ad.respondToPermission!(e.requestId, "no"); });
      return { req: evs.find((e) => e.type === "permission.requested") as any, outcome: x.outcome() };
    };
    const direct = await scenario({ call: { toolCallId: "t1", kind: "execute", title: "ls" } });
    expect(direct.req).toMatchObject({ toolKind: "execute", toolCallId: "t1", paths: undefined });
    expect(direct.outcome).toEqual({ outcome: "selected", optionId: "no" }); // Roots answers only when told to
    const fallback = await scenario({ pre: { sessionUpdate: "tool_call", toolCallId: "t2", title: "w", kind: "read", status: "pending" }, call: { toolCallId: "t2", title: "w" } });
    expect(fallback.req.toolKind).toBe("read");
    const none = await scenario({ call: { toolCallId: "tc-three" } });
    expect(none.req.toolKind).toBeUndefined();
  });

  test("permission paths: several, outside cwd as is, relative resolved, none -> undefined", async () => {
    const scenario = async (call: any, pre?: any) => {
      const x = ask(null, { call, pre });
      const ad = adapterFor(x.f);
      await ad.createSession({ rootsSessionId: "rs", cwd: "/work" });
      const evs = await run(ad, {}, async (e) => { if (e.type === "permission.requested") await ad.respondToPermission!(e.requestId, "no"); });
      return (evs.find((e) => e.type === "permission.requested") as any).paths;
    };
    expect(await scenario({ toolCallId: "a", kind: "edit", locations: [{ path: "/work/a.ts" }, { path: "src/b.ts" }], content: [{ type: "diff", path: "/work/c.ts", newText: "x" }] })).toEqual(["/work/a.ts", "/work/src/b.ts", "/work/c.ts"]);
    expect(await scenario({ toolCallId: "a", kind: "edit", locations: [{ path: "/etc/passwd" }, { path: "/work/ok.ts" }] })).toEqual(["/etc/passwd", "/work/ok.ts"]);
    expect(await scenario({ toolCallId: "a", kind: "edit" })).toBeUndefined();
    expect(await scenario({ toolCallId: "a", kind: "edit", locations: [] })).toBeUndefined();
    expect(await scenario({ toolCallId: "a", kind: "execute", locations: [{ path: "/work/a.ts" }] })).toBeUndefined();
    expect(await scenario({ toolCallId: "a", kind: "move", locations: [{ path: "/work/a.ts" }] })).toBeUndefined();
    // falls back to the earlier tool_call's list
    expect(await scenario({ toolCallId: "z", kind: "edit" }, { sessionUpdate: "tool_call", toolCallId: "z", title: "e", kind: "edit", locations: [{ path: "/work/z.ts" }] })).toEqual(["/work/z.ts"]);
  });

  test("attachments: image block only when the agent advertises image; files as paths in text", async () => {
    const png = `/tmp/roots-acp-${process.pid}.png`;
    writeFileSync(png, new Uint8Array([1, 2, 3]));
    const mk = (image: boolean) => {
      const got: any[] = [];
      const fake = fakeAcpAgent((a) => { a.onRequest("session/prompt", async (c: any) => { got.push(c.params.prompt); return { stopReason: "end_turn" }; }); }, { caps: { promptCapabilities: { image } } });
      return { fake, got };
    };
    const att = [{ path: png, kind: "image" as const }, { path: "/a/d.pdf", kind: "file" as const }];
    const yes = mk(true);
    const ad = adapterFor(yes.fake);
    await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" });
    expect((await ad.getCapabilities()).images).toBe(true);
    await run(ad, { attachments: att });
    expect(yes.got[0]).toEqual([{ type: "text", text: "x\n\nAttached files:\n- /a/d.pdf" }, { type: "image", data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/png" }]);
    const no = mk(false);
    const ad2 = adapterFor(no.fake);
    await run(ad2, { attachments: att });
    expect(no.got[0]).toEqual([{ type: "text", text: `x\n\nAttached files:\n- ${png}\n- /a/d.pdf` }]);
  });

  test("rawCommand is sent verbatim", async () => {
    const got: any[] = [];
    const fake = fakeAcpAgent((a) => { a.onRequest("session/prompt", async (c: any) => { got.push(c.params.prompt); return { stopReason: "end_turn" }; }); });
    await run(adapterFor(fake), { prompt: "/compact", rawCommand: true, handoffContext: "CTX", attachments: [{ path: "/q", kind: "file" }] });
    expect(got[0]).toEqual([{ type: "text", text: "/compact" }]);
  });

  test("session cost becomes the cost of each turn; unknown for a session Roots did not start", async () => {
    let total = 0;
    const fake = () => fakeAcpAgent((a) => {
      a.onRequest("session/prompt", async (c: any) => {
        total += 0.25;
        await c.client.notify("session/update", { sessionId: "sess-1", update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: total, currency: "USD" } } });
        return { stopReason: "end_turn" };
      });
    });
    const cost = async (ad: AcpAdapter) => ((await run(ad)).find((e) => e.type === "usage.updated") as any).costUsd;
    const ad = adapterFor(fake());
    await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp" });
    expect([await cost(ad), await cost(ad)]).toEqual([0.25, 0.25]);
    expect(await cost(adapterFor(fake()))).toBeUndefined();
  });

  test("usage_update -> contextTokens/contextWindow/cost", () => {
    const ev = new UpdateMapper("t").map({ sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.02, currency: "USD" } })[0]!.body;
    expect(ev).toEqual({ type: "usage.updated", contextTokens: 1200, contextWindow: 200000, costUsd: 0.02 });
  });

  test("elicitation form: advertised, typed answers, dismissal declines, turn end cancels", async () => {
    const schema = { type: "object", required: ["n"], properties: { n: { type: "integer", title: "Count" }, ok: { type: "boolean", title: "OK" }, c: { type: "string", oneOf: [{ const: "r", title: "Red" }] }, m: { type: "array", items: { anyOf: [{ const: "a", title: "A" }] } } } };
    let initCaps: any;
    const scenario = async (answer: any, leaveOpen = false) => {
      let res: any;
      const fake = fakeAcpAgent((a) => {
        a.onRequest("session/prompt", async (c: any) => {
          const p = c.client.request("elicitation/create", { sessionId: "sess-1", mode: "form", message: "Need", requestedSchema: schema });
          if (leaveOpen) return { stopReason: "end_turn" }; // never awaited: the turn ends under the question
          res = await p;
          return { stopReason: "end_turn" };
        });
      });
      const ad = adapterFor(fake);
      const evs = await run(ad, {}, async (e) => { if (e.type === "question.requested" && !leaveOpen) await ad.answerQuestion!(e.requestId, answer); });
      initCaps = fake;
      return { evs, res, fake };
    };
    const ok = await scenario({ n: ["7"], ok: ["Yes"], c: ["Red"], m: ["A"] });
    expect(ok.res).toEqual({ action: "accept", content: { n: 7, ok: true, c: "r", m: ["a"] } });
    expect(ok.evs.find((e) => e.type === "question.resolved")).toMatchObject({ answered: true });
    expect((ok.evs.find((e) => e.type === "question.requested") as any).questions.map((q: any) => q.id)).toEqual(["n", "ok", "c", "m"]);
    expect((await scenario(null)).res).toEqual({ action: "decline" });
    // abort while open: the question is cancelled and the agent gets "cancel"
    let res: any;
    const fake = fakeAcpAgent((a) => { a.onRequest("session/prompt", async (c: any) => { res = await c.client.request("elicitation/create", { sessionId: "sess-1", mode: "form", message: "Need", requestedSchema: schema }); return { stopReason: "cancelled" }; }); a.onNotification("session/cancel", () => {}); });
    const ad = adapterFor(fake);
    const ac = new AbortController();
    const evs = await collect(ad.execute(session, { turnId: "t1", prompt: "x" }, ac.signal), (e) => { if (e.type === "question.requested") ac.abort(); });
    expect(evs.find((e) => e.type === "question.resolved")).toMatchObject({ answered: false });
    expect(res).toEqual({ action: "cancel" });
    expect(initCaps).toBeTruthy();
  });

  test("elicitation url: shows the URL; I opened it accepts", async () => {
    let res: any;
    const fake = fakeAcpAgent((a) => { a.onRequest("session/prompt", async (c: any) => { res = await c.client.request("elicitation/create", { sessionId: "sess-1", mode: "url", message: "Sign in", url: "https://x.test/a", elicitationId: "e1" }); return { stopReason: "end_turn" }; }); });
    const ad = adapterFor(fake);
    const evs = await run(ad, {}, async (e) => { if (e.type === "question.requested") { expect(e.questions[0]!.text).toContain("https://x.test/a"); await ad.answerQuestion!(e.requestId, { url: ["I opened it"] }); } });
    expect(res).toEqual({ action: "accept" });
    expect(evs.at(-1)!.type).toBe("turn.completed");
  });

  test("mcpServers: stdio always; http only when advertised, else skipped with one status naming it", async () => {
    const list = [{ name: "fs", command: "npx", args: ["a"], env: { K: "v" } }, { name: "web", url: "http://w", headers: { A: "b" } }];
    expect(acpMcpServers(list, {})).toEqual({ servers: [{ name: "fs", command: "npx", args: ["a"], env: [{ name: "K", value: "v" }] }], skipped: ["web"] });
    expect(acpMcpServers(list, { mcpCapabilities: { http: true } }).servers[1]).toEqual({ type: "http", name: "web", url: "http://w", headers: [{ name: "A", value: "b" }] });

    const fake = fakeAcpAgent((a) => { a.onRequest("session/prompt", async () => ({ stopReason: "end_turn" })); }, { loadSession: true });
    const ad = adapterFor(fake);
    const s = await ad.createSession({ rootsSessionId: "rs", cwd: "/tmp", mcpServers: list });
    expect(fake.received.find((m) => m.method === "session/new")!.params.mcpServers).toEqual([{ name: "fs", command: "npx", args: ["a"], env: [{ name: "K", value: "v" }] }]);
    const evs = await run(ad, {}, undefined, s);
    const st = evs.filter((e) => e.type === "reasoning.status") as any[];
    expect(st).toHaveLength(1);
    expect(st[0].text).toContain("web");
    expect(st[0].text).not.toContain("http://w");
    expect(JSON.stringify(evs)).not.toContain('"v"');
    const evs2 = await run(ad, {}, undefined, s);
    expect(evs2.filter((e) => e.type === "reasoning.status")).toHaveLength(0);
    await ad.resumeSession!("sess-1", { rootsSessionId: "rs", cwd: "/tmp", mcpServers: list });
    expect(fake.received.find((m) => m.method === "session/load")!.params.mcpServers).toHaveLength(1);

    const fake2 = fakeAcpAgent(() => {}, { caps: { mcpCapabilities: { http: true } } });
    await adapterFor(fake2).createSession({ rootsSessionId: "rs", cwd: "/tmp", mcpServers: list });
    expect(fake2.received.find((m) => m.method === "session/new")!.params.mcpServers).toHaveLength(2);
  });
});
