import type { ControllerNotification, RootsController, SendOptions } from "./controller.ts";
import type { NewSession, SessionRow } from "../storage/repositories.ts";
import type { AccessLevel } from "./types.ts";

export type Activity = "working" | "waiting" | "idle";
export interface PoolNotice { sessionId: string; title: string; kind: "finished" | "failed" | "waiting"; text: string }

/** What a session needs from the user right now. */
export function activityOf(c: RootsController): Activity {
  const s = c.getState();
  if (s.activeTurn?.permissions.length || s.activeTurn?.questions.length) return "waiting";
  return s.busy ? "working" : "idle";
}

/**
 * Several sessions at once. One controller per session that is open or still working; all share the same
 * agents and database. Leaving a session that works keeps it running in the background.
 */
export class SessionPool {
  private background = new Map<string, { ctl: RootsController; off: () => void }>();
  private listeners = new Set<() => void>();
  private noticeListeners = new Set<(n: PoolNotice) => void>();

  constructor(private cur: RootsController) {}

  get current(): RootsController { return this.cur; }
  /** Called when another session becomes current or a background session changes state. */
  onChange(l: () => void): () => void { this.listeners.add(l); return () => this.listeners.delete(l); }
  onNotice(l: (n: PoolNotice) => void): () => void { this.noticeListeners.add(l); return () => this.noticeListeners.delete(l); }
  private changed() { for (const l of [...this.listeners]) l(); }

  /** Session id -> activity, for every session this process holds. */
  activity(): Map<string, Activity> {
    const m = new Map<string, Activity>();
    for (const c of [this.cur, ...[...this.background.values()].map((b) => b.ctl)]) {
      const id = c.getState().session?.id;
      if (id) m.set(id, activityOf(c));
    }
    return m;
  }
  controllerFor(sessionId: string): RootsController | undefined {
    return this.cur.getState().session?.id === sessionId ? this.cur : this.background.get(sessionId)?.ctl;
  }
  /** Other sessions now working in the same directory: they can overwrite each other's files. */
  sharingDirectory(ctl: RootsController): string[] {
    const path = ctl.getState().session?.projectPath;
    return [this.cur, ...[...this.background.values()].map((b) => b.ctl)]
      .filter((c) => c !== ctl && c.getState().busy && c.getState().session?.projectPath === path)
      .map((c) => c.getState().session!.title);
  }

  /** Keep a controller alive in the background until its work is done, then let it go. */
  private keep(ctl: RootsController) {
    const id = ctl.getState().session!.id;
    let last = activityOf(ctl);
    const off = ctl.subscribe((n: ControllerNotification) => {
      if (n.kind === "state") {
        const a = activityOf(ctl);
        if (a !== last) {
          last = a;
          if (a === "waiting") this.say(ctl, "waiting", "needs your answer");
          this.changed();
        }
      } else if (n.event.type === "turn.completed") this.say(ctl, "finished", "finished");
      else if (n.event.type === "execution.error") this.say(ctl, "failed", `failed: ${n.event.message}`);
    });
    this.background.set(id, { ctl, off });
  }
  private say(ctl: RootsController, kind: PoolNotice["kind"], what: string) {
    const s = ctl.getState().session;
    if (s) for (const l of [...this.noticeListeners]) l({ sessionId: s.id, title: s.title, kind, text: `"${s.title}" ${what}. Open it: /open ${s.id.slice(0, 8)}` });
  }
  /** Drop background controllers with nothing left to do. */
  private prune() {
    for (const [id, b] of [...this.background]) {
      const s = b.ctl.getState();
      if (s.busy || (s.queue.length && !s.queuePaused) || s.goal) continue;
      this.background.delete(id);
      b.off();
      void b.ctl.detach();
    }
  }
  /** Make room for another session: a working one moves to the background, an idle one is reused. */
  private leave(): RootsController {
    this.prune();
    const s = this.cur.getState();
    if (!s.session || (!s.busy && !s.goal)) return this.cur;
    const next = this.cur.sibling();
    this.keep(this.cur);
    return next;
  }

  async newSession(projectPath: string, extra: NewSession = {}): Promise<void> {
    const ctl = this.leave();
    await ctl.newSession(projectPath, extra);
    this.cur = ctl;
    this.changed();
  }
  async open(idOrPrefix: string): Promise<void> {
    const row = this.cur.repos.sessions.find(idOrPrefix);
    if (!row) throw new Error(`No session "${idOrPrefix}"`);
    if (this.cur.getState().session?.id === row.id) return;
    const held = this.background.get(row.id);
    if (held) {
      held.off();
      this.background.delete(row.id);
      const s = this.cur.getState();
      if (s.session && (s.busy || s.goal)) this.keep(this.cur); else void this.cur.detach();
      this.cur = held.ctl;
      this.prune();
    } else {
      const ctl = this.leave();
      await ctl.resumeSession(row.id);
      this.cur = ctl;
    }
    this.changed();
  }
  /** Start a prompt in another session without leaving the current one. Returns at once. */
  async startInBackground(row: SessionRow, prompt: string, opts: SendOptions = {}, open: { access?: AccessLevel } = {}): Promise<RootsController> {
    this.prune();
    const held = this.controllerFor(row.id);
    const ctl = held ?? this.cur.sibling();
    if (!held) { await ctl.resumeSession(row.id, open); this.keep(ctl); }
    void ctl.submit(prompt, opts).catch((e) => this.say(ctl, "failed", `failed: ${e instanceof Error ? e.message : e}`)).finally(() => this.changed());
    this.changed();
    return ctl;
  }
  /** Stop work in a session (if any) and forget its controller, e.g. before it is deleted or its folder removed. */
  async release(sessionId: string): Promise<void> {
    const b = this.background.get(sessionId);
    if (b) { this.background.delete(sessionId); b.off(); await b.ctl.detach(); this.changed(); }
    else if (this.cur.getState().session?.id === sessionId) await this.cur.cancel();
  }
  workingInBackground(): number { return [...this.background.values()].filter((b) => b.ctl.getState().busy).length; }

  /** Stop everything, then the shared agents. */
  async dispose(): Promise<void> {
    const all = [...this.background.values()];
    this.background.clear();
    for (const b of all) b.off();
    await Promise.allSettled(all.map((b) => b.ctl.detach()));
    this.listeners.clear();
    this.noticeListeners.clear();
    await this.cur.dispose();
  }
  async cancelAll(): Promise<void> {
    await Promise.allSettled([this.cur, ...[...this.background.values()].map((b) => b.ctl)].map((c) => c.cancel()));
  }
}
