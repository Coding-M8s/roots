import { agent as acpAgent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { AcpTransport } from "../../src/harnesses/acp/client.ts";
import type { AgentEvent, DriverContext } from "../../src/core/types.ts";

export function pipe() {
  return new TransformStream<Uint8Array, Uint8Array>();
}

export function memCtx(secrets: Record<string, string> = {}, dataDir = "/tmp/roots-test-data"): DriverContext {
  return { dataDir, log() {}, getSecret: async (n) => secrets[n] };
}

export async function collect(it: AsyncIterable<AgentEvent>, onEvent?: (e: AgentEvent) => void | Promise<void>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) {
    out.push(e);
    await onEvent?.(e);
  }
  return out;
}

export interface FakeAcp {
  transport: AcpTransport;
  received: { method: string; params: any }[];
  killed: () => boolean;
  exit(code?: number): void;
}

/** In-memory ACP agent. `setup` registers prompt behaviour. */
export function fakeAcpAgent(
  setup: (a: ReturnType<typeof acpAgent>, helpers: { received: FakeAcp["received"] }) => void,
  opts: { loadSession?: boolean; models?: boolean; agentInfo?: { name: string; version?: string }; caps?: Record<string, unknown> } = {},
): FakeAcp {
  const c2a = pipe();
  const a2c = pipe();
  const received: FakeAcp["received"] = [];
  let killed = false;
  let resolveExit!: (c: number | null) => void;
  const exited = new Promise<number | null>((r) => (resolveExit = r));
  const app = acpAgent({ name: "fake" });
  app.onRequest("initialize", () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: opts.loadSession ?? false, promptCapabilities: { image: false }, ...(opts.caps ?? {}) },
    authMethods: [],
    ...(opts.agentInfo ? { agentInfo: { version: "0", ...opts.agentInfo } } : {}),
  }));
  app.onRequest("session/new", (c: any) => {
    received.push({ method: "session/new", params: c.params });
    return {
      sessionId: "sess-1",
      ...(opts.models ? { models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "Model 1" }, { modelId: "m2", name: "Model 2" }] } } : {}),
    };
  });
  app.onRequest("session/load", (c: any) => {
    received.push({ method: "session/load", params: c.params });
    return {};
  });
  setup(app, { received });
  app.connect(ndJsonStream(a2c.writable, c2a.readable));
  return {
    transport: { stdin: c2a.writable, stdout: a2c.readable, exited, kill: () => { killed = true; resolveExit(null); } },
    received,
    killed: () => killed,
    exit: (code = 1) => resolveExit(code),
  };
}

export interface FakeCodex {
  transport: AcpTransport;
  received: any[];
  send(msg: unknown): void;
  killed: () => boolean;
}

/** In-memory codex app-server: `handle` answers requests, returns a result (or {error}). */
export function fakeCodexServer(handle: (msg: any, srv: FakeCodex) => unknown | Promise<unknown>): FakeCodex {
  const c2s = pipe();
  const s2c = pipe();
  const received: any[] = [];
  let killed = false;
  let resolveExit!: (c: number | null) => void;
  const exited = new Promise<number | null>((r) => (resolveExit = r));
  const w = s2c.writable.getWriter();
  const enc = new TextEncoder();
  const srv: FakeCodex = {
    transport: { stdin: c2s.writable, stdout: s2c.readable, exited, kill: () => { killed = true; resolveExit(null); } },
    received,
    send: (m) => void w.write(enc.encode(JSON.stringify(m) + "\n")),
    killed: () => killed,
  };
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of c2s.readable as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        received.push(msg);
        if (msg.method && msg.id !== undefined) {
          const r: any = await handle(msg, srv);
          if (r !== undefined) srv.send(r && r.__error ? { id: msg.id, error: r.__error } : { id: msg.id, result: r });
        } else {
          await handle(msg, srv);
        }
      }
    }
  })();
  return srv;
}
