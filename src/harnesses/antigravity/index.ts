/**
 * Antigravity driver: `agy acp` (https://antigravity.google/docs/acp). Live-unverified: `agy` is not installed
 * on the development machine, so every behaviour here is tested against fakes only.
 *
 * Auth:
 *  - gemini_api_key (default): GEMINI_API_KEY goes in the child env only. Roots calls
 *    authenticate("gemini-api-key") even when agy does not advertise it.
 *  - antigravity_login: Roots starts only the `agy` on PATH. It never calls authenticate (it would open a browser login).
 *    agy reuses its own login. An ACP "authentication required" error (-32000) becomes a sign-in message.
 *  - Both modes strip inherited Google and Gemini credential and project variables, so billing cannot move
 *    silently. Roots cannot prove which credential agy uses when both a key and a stored login exist.
 *  - Not passed, because they are not on the official page: --gemini-dir, --app-data-dir, AGY_* storage settings.
 *  - Permission requests whose toolCallId starts with "interaction_" are questions. Their option names reach
 *    the user unchanged (the shared ACP client already passes them through).
 */
import { AUTH_METHODS, defaultAuthMethodId } from "../../core/compliance.ts";
import type { AgentInstanceConfig, DriverContext, DriverDefinition } from "../../core/types.ts";
import { AcpAdapter } from "../acp/adapter.ts";
import { runCommand, stripAnsi } from "../util.ts";

export const AGY_MIN_VERSION: [number, number, number] = [1, 5, 1];
const VERSION_MESSAGE = "Roots needs Antigravity CLI 1.5.1 or later. Run the install command again: curl -fsSL https://antigravity.google/cli/install.sh | bash";
const NOT_SIGNED_IN = "Antigravity is not signed in. Run `agy login` in your terminal.";

/** Inherited variables removed from the child env in both modes (GEMINI_API_KEY is handled per mode). */
export const STRIPPED_ENV = [
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GEMINI_HOME",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
] as const;

/** First `x.y.z` in a version string such as "1.5.22" or "agy_acp_server_1.5.22". */
export function parseAgyVersion(text: string | undefined | null): [number, number, number] | undefined {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Refusal message when the version is known and too old. An unparseable version never blocks. */
export function agyVersionProblem(text: string | undefined | null): string | null {
  const v = parseAgyVersion(text);
  if (!v) return null;
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== AGY_MIN_VERSION[i]!) return v[i]! < AGY_MIN_VERSION[i]! ? VERSION_MESSAGE : null;
  }
  return null;
}

/** Flags that skip every question, or turn agy into a model for another program. Google's terms forbid the second. */
const REFUSED_FLAGS = ["--dangerously-skip-permissions", "--input-format", "--output-format", "--json-schema", "--remote-agent", "--remote-control", "--settings"];

/** Why this setup must not start, or null. The sign-in is allowed only with the unmodified program. */
export function agyLaunchProblem(instance: Pick<AgentInstanceConfig, "executable" | "args">, methodId: string): string | null {
  const flag = instance.args?.find((a) => REFUSED_FLAGS.includes(a.split("=")[0]!));
  if (flag) return `Roots does not start Antigravity with ${flag.split("=")[0]}.`;
  if (methodId === "antigravity_login" && instance.executable && instance.executable !== "agy") return "With the Antigravity sign-in, Roots starts only the `agy` on your PATH. Remove the custom program, or use a Gemini API key.";
  return null;
}

export interface AntigravityDeps {
  /** Test seam: returns the output of `agy --version`. */
  runVersion?: (exe: string, env: Record<string, string | undefined>) => Promise<string>;
}

async function defaultVersion(exe: string, env: Record<string, string | undefined>): Promise<string> {
  const r = await runCommand([exe, "--version"], { env, timeoutMs: 15000 });
  return stripAnsi(r.stdout); // not stderr: a warning there could contain another version number
}

export function createAntigravityAdapter(
  instance: AgentInstanceConfig,
  ctx: DriverContext,
  overrides: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {},
  deps: AntigravityDeps = {},
) {
  const isKey = (id: string) => id === "gemini_api_key";
  return new AcpAdapter({
    driverId: "antigravity",
    instance,
    ctx,
    executables: ["agy"],
    command: (exe) => ({ command: exe, args: ["acp", ...(instance.args ?? [])] }),
    buildEnv: ({ method, secret }) => ({
      ...Object.fromEntries(STRIPPED_ENV.map((n) => [n, undefined])),
      GEMINI_API_KEY: isKey(method.id) ? secret : undefined,
    }),
    // The login mode calls no authenticate: agy reuses its own login.
    acpAuthMethodId: (method) => (isKey(method.id) ? { methodId: "gemini-api-key", ifMissing: "force" } : undefined),
    authRequiredMessage: (method) => (isKey(method.id) ? undefined : NOT_SIGNED_IN),
    preflight: async (exe, env, method) => {
      const problem = agyLaunchProblem(instance, method.id);
      if (problem) return problem;
      try {
        return agyVersionProblem(await (deps.runVersion ?? defaultVersion)(exe, env));
      } catch {
        return null; // cannot read the version: do not block
      }
    },
    checkAgentInfo: (info) => agyVersionProblem(parseAgyVersion(info?.version) ? info.version : info?.name),
    ...overrides,
  });
}

export const antigravityDriver: DriverDefinition = {
  id: "antigravity",
  displayName: "Antigravity",
  executables: ["agy"],
  authMethods: AUTH_METHODS.antigravity,
  defaultAuthMethodId: defaultAuthMethodId("antigravity"),
  createAdapter: (instance, ctx) => createAntigravityAdapter(instance, ctx),
};
