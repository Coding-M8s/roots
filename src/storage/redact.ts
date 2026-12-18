/** Secret redaction shared by storage and the controller (handoff text sent to other agents). */

/** Patterns for credential-looking values. Keep in sync with docs/provider-compliance.md. */
export const SECRET_PATTERN_SOURCES = [
  String.raw`sk-ant-[\w-]{8,}`,
  String.raw`sk-[\w-]{16,}`,
  String.raw`xai-[\w-]{16,}`,
  String.raw`gh[pousr]_\w{20,}`,
  String.raw`github_pat_\w{20,}`,
  String.raw`AKIA[0-9A-Z]{16}`,
  String.raw`AIza[\w-]{30,}`,
  String.raw`xox[abprs]-[\w-]{10,}`,
  String.raw`eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}`, // JWT
  String.raw`Bearer\s+[A-Za-z0-9._~+/=-]{20,}`,
];
export const SECRET_VALUE = new RegExp(`\\b(${SECRET_PATTERN_SOURCES.join("|")})`);
const SECRET_VALUE_G = new RegExp(`\\b(${SECRET_PATTERN_SOURCES.join("|")})`, "g");
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
/** KEY=value / "key": "value" assignments with secret-looking names. */
const ASSIGNMENT = /((?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi;

export const REDACTED = "[REDACTED]";

/** Replace credential-looking substrings. Safe to call on any text; idempotent. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(PRIVATE_KEY, REDACTED)
    .replace(SECRET_VALUE_G, REDACTED)
    .replace(ASSIGNMENT, (_m, pre: string, val: string) => (val === REDACTED ? _m : `${pre}${REDACTED}`));
}
