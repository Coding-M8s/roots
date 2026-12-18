const MAX = 4000;

async function run(cwd: string, args: string[]): Promise<string> {
  try {
    const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? out.trim() : "";
  } catch {
    return "";
  }
}

/** `git status --short` + `git diff --stat`, capped. Empty string for non-repos. */
export async function gitSummary(cwd: string): Promise<string> {
  const [status, diff] = await Promise.all([run(cwd, ["status", "--short"]), run(cwd, ["diff", "--stat"])]);
  const text = [status && `git status --short:\n${status}`, diff && `git diff --stat:\n${diff}`].filter(Boolean).join("\n\n");
  return text.length > MAX ? text.slice(0, MAX) + "\n… (truncated)" : text;
}
