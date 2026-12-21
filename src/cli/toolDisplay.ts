export type ToolDisplay = "all" | "failed" | "none";

export function toolDisplay(value: unknown): ToolDisplay {
  return value === "failed" || value === "none" ? value : "all";
}

export function showTool(mode: ToolDisplay, failed: boolean): boolean {
  return mode === "all" || (mode === "failed" && failed);
}
