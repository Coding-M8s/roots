/** The steps that `roots auth` and `roots setup` share: the opt-in text, the key prompt and the key store. */
import { RISK_NOTICE } from "../core/compliance.ts";
import type { AuthMethodSpec } from "../core/types.ts";
import type { SecretStore } from "../config/secrets.ts";
import { billingLabel } from "./format.ts";

/** What a person reads before an opt-in: the method, the evidence and the risk. */
export function optinNotice(m: AuthMethodSpec): string {
  return [`Method:     ${m.label} (${m.id}) ${billingLabel(m.mode)}`, `Compliance: ${m.compliance}`, `Evidence:   ${m.evidence}`, m.notes ? `Notes:      ${m.notes}` : "", "", RISK_NOTICE, ""].filter((l, i, arr) => l || arr[i - 1] !== "").join("\n");
}

export const OPTIN_PROMPT = 'Type "yes" to opt in: ';

/** Keep a key in the password store. Resolves with an error line, or undefined. */
export async function storeKey(secrets: Pick<SecretStore, "set">, name: string, value: string): Promise<string | undefined> {
  try { await secrets.set(name, value); } catch (e) { return `Could not store the key in the OS keychain: ${e instanceof Error ? e.message : e}`; }
  return undefined;
}

export function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let buf = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (d: string) => {
      for (const ch of d) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") { done(); return; }
        if (ch === "\u0003") { buf = ""; done(); return; }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    const done = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      process.stderr.write("\n");
      resolve(buf);
    };
    stdin.on("data", onData);
  });
}
