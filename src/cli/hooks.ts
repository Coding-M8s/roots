import { useEffect, useRef, useState } from "react";
import type { ControllerState, RootsController } from "../core/controller.ts";

export interface LiveState {
  state: ControllerState;
  /** Latest reasoning status line for the running turn. */
  reasoning?: string;
}

/** Subscribe to controller state (already throttled ~30/s) and the reasoning status event. */
export function useController(ctl: RootsController): LiveState {
  const [state, setState] = useState<ControllerState>(() => ctl.getState());
  const [reasoning, setReasoning] = useState<string | undefined>();
  const owner = useRef(ctl);
  useEffect(() => { owner.current = ctl; }, [ctl]);
  useEffect(() => {
    setReasoning(undefined);
    setState(ctl.getState());
    return ctl.subscribe((n) => {
      if (n.kind === "state") { setState(n.state); return; }
      const t = n.event.type;
      if (n.event.type === "reasoning.status") setReasoning(n.event.text);
      else if (t === "message.delta" || t === "turn.completed" || t === "execution.error" || t === "execution.cancelled") setReasoning(undefined);
    });
  }, [ctl]);
  // Another controller was given (session switched): do not show the old session for one frame.
  return owner.current === ctl ? { state, reasoning } : { state: ctl.getState() };
}

/** Frame-based spinner. Interval only runs while mounted. */
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export function useSpinner(active = true): string {
  const [i, setI] = useState(0);
  const ref = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    ref.current = setInterval(() => setI((x) => (x + 1) % FRAMES.length), 100);
    return () => clearInterval(ref.current);
  }, [active]);
  return FRAMES[i]!;
}
