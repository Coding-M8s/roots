import { agent as acpAgent, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { pipe, type FakeAcp } from "./helpers.ts";

/**
 * Fake ACP agent that advertises auth methods and records `authenticate` calls.
 * (fakeAcpAgent in helpers.ts always advertises none.) `setup` may add more handlers.
 */
export function fakeAuthAgent(
  authMethods: string[],
  setup: (a: ReturnType<typeof acpAgent>) => void = () => {},
  opts: { agentInfo?: { name: string; version?: string }; sessionError?: { code: number; message: string } } = {},
): FakeAcp & { auth: any[] } {
  const c2a = pipe();
  const a2c = pipe();
  const received: FakeAcp["received"] = [];
  const auth: any[] = [];
  let killed = false;
  let resolveExit!: (c: number | null) => void;
  const exited = new Promise<number | null>((r) => (resolveExit = r));
  const app = acpAgent({ name: "fake" });
  app.onRequest("initialize", () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
    authMethods: authMethods.map((id) => ({ id, name: id })),
    ...(opts.agentInfo ? { agentInfo: { version: "0", ...opts.agentInfo } } : {}),
  }));
  app.onRequest("authenticate", (c: any) => {
    auth.push(c.params);
    return {};
  });
  app.onRequest("session/new", (c: any) => {
    received.push({ method: "session/new", params: c.params });
    if (opts.sessionError) throw new RequestError(opts.sessionError.code, opts.sessionError.message);
    return { sessionId: "sess-1" };
  });
  app.onRequest("session/load", (c: any) => {
    received.push({ method: "session/load", params: c.params });
    return {};
  });
  setup(app);
  app.connect(ndJsonStream(a2c.writable, c2a.readable));
  return {
    transport: { stdin: c2a.writable, stdout: a2c.readable, exited, kill: () => { killed = true; resolveExit(null); } },
    received,
    auth,
    killed: () => killed,
    exit: (code = 1) => resolveExit(code),
  };
}
