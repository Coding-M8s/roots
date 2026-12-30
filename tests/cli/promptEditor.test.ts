import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editPrompt } from "../../src/cli/promptEditor.ts";

const suspend = <T,>(run: () => Promise<T>) => run();

test("the prompt is private, passed verbatim, and removed when the editor exits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "roots-editor-test-"));
  try {
    const script = join(dir, "editor.sh");
    const marker = join(dir, "filename");
    const prompt = "  draft with 'quotes'\nsecond line\n";
    const original = join(dir, "original");
    await writeFile(original, prompt, { mode: 0o600 });
    await writeFile(script, [
      'cmp -s "$1" "$ROOTS_TEST_EDITOR_ORIGINAL" || exit 32',
      // Check the mode on macOS and Linux.
      'mode=$(stat -f %Lp "$1" 2>/dev/null) || mode=$(stat -c %a "$1")',
      'test "$mode" = 600 || exit 33',
      'printf "%s" "$1" > "$ROOTS_TEST_EDITOR_MARKER"',
      'printf "  saved text\\n\\n" > "$1"',
    ].join("\n"));
    expect(await editPrompt(prompt, suspend, { ...process.env, VISUAL: `sh "${script}"`, EDITOR: "false", ROOTS_TEST_EDITOR_MARKER: marker, ROOTS_TEST_EDITOR_ORIGINAL: original })).toBe("  saved text\n\n");
    await expect(readFile(await readFile(marker, "utf8"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
