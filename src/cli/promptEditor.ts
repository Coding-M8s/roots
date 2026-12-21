import { constants, rmSync } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function editPrompt(text: string, suspend: <T>(run: () => Promise<T>) => Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const editor = env.VISUAL?.trim() || env.EDITOR?.trim();
  if (!editor) throw new Error("Set VISUAL or EDITOR to open the prompt in an editor.");
  const dir = await mkdtemp(join(tmpdir(), "roots-prompt-"));
  const file = join(dir, "prompt.txt");
  const cleanup = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* process is exiting */ }
  };
  process.once("exit", cleanup);
  try {
    await writeFile(file, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    // Editor commands can have arguments. Only the user's environment supplies shell code.
    // The filename is a separate argument and prompt text only goes into the file.
    const code = await suspend(() => Bun.spawn(
      ["sh", "-c", `exec ${editor} "$1"`, "roots-editor", file],
      { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
    ).exited);
    if (code === 127) throw new Error("Editor command was not found. Check VISUAL or EDITOR.");
    if (code !== 0) throw new Error(`Editor exited with status ${code}.`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error("The editor did not leave a private prompt file.");
      }
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } finally {
    try { await rm(dir, { recursive: true, force: true }); }
    finally { process.off("exit", cleanup); }
  }
}
