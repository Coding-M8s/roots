import { printable } from "./format.ts";

export type NotifyMode = "on" | "off" | "bell";
export type TurnNotice = "finished" | "failed" | "waiting";
export type WindowState = "Ready" | "Working" | "Waiting";

const NOTICE: Record<TurnNotice, string> = {
  finished: "Agent finished",
  failed: "Agent turn failed",
  waiting: "Agent needs an answer",
};
const ESC = "\x1b";
const ST = ESC + "\\";
const FOCUS = /\x1b\[(I|O|200~|201~)/g;
const FOCUS_PREFIXES = ["\x1b", "\x1b[", "\x1b[2", "\x1b[20", "\x1b[200", "\x1b[201"];

export function notifyMode(value: unknown): NotifyMode {
  return value === "off" || value === "bell" ? value : "on";
}

type InputStream = Pick<NodeJS.ReadStream, "on" | "off">;

export class TerminalNotifications {
  private readonly tracked: boolean;
  private readonly protocol: "kitty" | "osc9" | undefined;
  private focused?: boolean;
  private pasting = false;
  private pending = "";
  private started = false;
  private lastTitle?: string;
  private paused = false;
  private stream?: InputStream;
  private readonly onData = (chunk: string | Buffer) => this.input(chunk);

  constructor(private readonly write: (text: string) => void, env: NodeJS.ProcessEnv = process.env) {
    const term = env.TERM ?? "";
    const program = env.TERM_PROGRAM ?? "";
    if (env.TMUX || env.STY || /^(screen|tmux)/i.test(term)) {
      this.tracked = false;
      return;
    }
    const kitty = term === "xterm-kitty" || !!env.KITTY_WINDOW_ID;
    const osc9 = /^(iTerm\.app|WezTerm|ghostty)$/i.test(program);
    this.protocol = kitty ? "kitty" : osc9 ? "osc9" : undefined;
    this.tracked = kitty || osc9 || program === "Apple_Terminal" || /^(xterm|foot|alacritty)/i.test(term) || !!env.VTE_VERSION;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.tracked) this.write(ESC + "[22;2t" + ESC + "[?1004h");
  }

  /** Read focus reports from this stream. */
  listen(stream: InputStream): void {
    this.stream = stream;
    stream.on("data", this.onData);
  }

  /** Another program gets the terminal. It must not get focus reports, and Roots must not read its keys. */
  pause(): void {
    if (!this.started || this.paused) return;
    this.paused = true;
    this.stream?.off("data", this.onData);
    if (this.tracked) this.write(ESC + "[?1004l");
  }

  resume(): void {
    if (!this.started || !this.paused) return;
    this.paused = false;
    this.focused = undefined;
    this.pasting = false;
    this.pending = "";
    this.stream?.on("data", this.onData);
    // The other program can change the window title.
    if (this.tracked) this.write(ESC + "[?1004h" + (this.lastTitle ? ESC + "]2;" + this.lastTitle + ST : ""));
  }

  close(): void {
    this.stream?.off("data", this.onData);
    if (!this.started) return;
    this.started = false;
    this.paused = false;
    this.focused = undefined;
    this.pasting = false;
    this.pending = "";
    // Some terminals cannot restore a saved title. An empty title first gives them their default one.
    const reset = this.lastTitle ? ESC + "]2;" + ST : "";
    this.lastTitle = undefined;
    if (this.tracked) this.write(ESC + "[?1004l" + reset + ESC + "[23;2t");
  }

  input(chunk: string | Buffer): void {
    if (!this.started || !this.tracked) return;
    const text = this.pending + chunk.toString();
    for (const match of text.matchAll(FOCUS)) {
      if (match[1] === "200~") this.pasting = true;
      else if (match[1] === "201~") this.pasting = false;
      else if (!this.pasting) this.focused = match[1] === "I";
    }
    this.pending = FOCUS_PREFIXES.findLast((prefix) => text.endsWith(prefix)) ?? "";
  }

  title(state: WindowState, sessionTitle: string): void {
    if (!this.started || !this.tracked) return;
    const name = printable(Bun.stripANSI(sessionTitle)).trim().slice(0, 160);
    const title = `Roots · ${state}${name ? ` · ${name}` : ""}`;
    if (title === this.lastTitle) return;
    this.lastTitle = title;
    if (this.paused) return;
    this.write(ESC + "]2;" + title + ST);
  }

  notice(kind: TurnNotice, mode: NotifyMode): void {
    if (!this.started || this.paused || mode === "off" || this.focused === true) return;
    const message = NOTICE[kind];
    if (mode === "bell" || !this.protocol) this.write("\x07");
    else if (this.protocol === "kitty") this.write(ESC + "]99;;Roots · " + message + ST);
    else this.write(ESC + "]9;Roots · " + message + ST);
  }
}
