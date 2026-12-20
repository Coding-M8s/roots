/**
 * Minimal JSON-RPC over stdio for `codex app-server`.
 * Wire format (verified against codex 0.171): newline-delimited JSON, the
 * "jsonrpc":"2.0" field is OMITTED in both directions.
 */
import type { AcpTransport } from "../acp/client.ts";

export type JsonRpcId = string | number;

export interface RpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

export type RpcTransport = AcpTransport;

export interface RpcHandlers {
  onNotification(method: string, params: any): void;
  /** Server-initiated request. Must eventually call respond()/respondError(). */
  onRequest(id: JsonRpcId, method: string, params: any): void;
  onExit(message: string): void;
}

export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<JsonRpcId, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private enc = new TextEncoder();
  private closed = false;
  private stderrBuf = "";
  handlers: RpcHandlers = { onNotification() {}, onRequest() {}, onExit() {} };

  constructor(private transport: RpcTransport, private stderrLimit = 16 * 1024) {
    this.writer = transport.stdin.getWriter();
    void this.readLoop();
    if (transport.stderr) void this.drainStderr(transport.stderr);
    transport.exited.then((code) => {
      if (this.closed) return;
      this.closed = true;
      const tail = this.stderrBuf.trim().split("\n").slice(-3).join(" | ");
      const msg = `codex app-server exited${code === null ? "" : ` with code ${code}`}${tail ? `: ${tail}` : ""}`;
      for (const p of this.pending.values()) p.reject(new Error(msg));
      this.pending.clear();
      this.handlers.onExit(msg);
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  stderrTail(): string {
    return this.stderrBuf;
  }

  private async drainStderr(s: ReadableStream<Uint8Array>) {
    const dec = new TextDecoder();
    try {
      for await (const c of s as any as AsyncIterable<Uint8Array>) {
        this.stderrBuf += dec.decode(c, { stream: true });
        if (this.stderrBuf.length > this.stderrLimit) this.stderrBuf = this.stderrBuf.slice(-this.stderrLimit);
      }
    } catch {}
  }

  private async readLoop() {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of this.transport.stdout as any as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) this.dispatch(line);
        }
      }
    } catch {}
  }

  private dispatch(line: string) {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // non-JSON noise on stdout
    }
    if (msg === null || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method === "string") {
      if (hasId) this.handlers.onRequest(msg.id, msg.method, msg.params);
      else this.handlers.onNotification(msg.method, msg.params);
      return;
    }
    if (hasId) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.code ?? -32000, msg.error.message ?? "error", msg.error.data));
      else p.resolve(msg.result);
    }
  }

  private write(obj: unknown): Promise<void> {
    if (this.closed) return Promise.reject(new Error("codex app-server is not running"));
    return this.writer.write(this.enc.encode(JSON.stringify(obj) + "\n"));
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params }).catch((e) => {
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: JsonRpcId, result: unknown): Promise<void> {
    return this.write({ id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string): Promise<void> {
    return this.write({ id, error: { code, message } satisfies RpcErrorShape });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error("codex app-server disposed"));
    this.pending.clear();
    try {
      this.writer.close().catch(() => {});
    } catch {}
    this.transport.kill();
  }
}
