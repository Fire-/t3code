import { byteLength } from "@t3tools/shared/memoryText";

export function clipBytes(value: string, max: number): string {
  if (byteLength(value) <= max) return value;
  let kept = "";
  let used = byteLength("…");
  for (const character of value) {
    used += byteLength(character);
    if (used > max) break;
    kept += character;
  }
  return `${kept.trimEnd()}…`;
}

// Sixteen or more characters with letters and digits mixed inside one part, so names such as
// `color-primary-500` and `process.env.API_KEY` are not values.
const KEY_VALUE = String.raw`(?=[\w-]{16})[\w-]*?(?=[a-z]{0,7}\d)(?=\d{0,7}[a-z])[a-z\d]{8}`;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\bgh[opsur]_\w{16,}/,
  /\bgithub_pat_\w{16,}/,
  /\bsk-[\w-]{16,}/,
  /\b[rs]k_(?:live|test)_\w{16,}/,
  /\bAIza[\w-]{30,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bglpat-[\w-]{20,}/,
  /\bhf_[A-Za-z0-9]{34}\b/,
  /\bxox[a-z]-[\w-]{8,}/,
  /\bAKIA[0-9A-Z]{12,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}/,
  // A placeholder such as `token=$TOKEN` or `password=<yours>` is not a value, and neither is
  // the `=` of a comparison or the backtick that closes `token=`.
  /(?:password|token)\s*=\s*(?:["']?[^\s"'`$<{=]|`\w)/i,
  // Prose follows a colon too, so the value needs a digit next to a letter: `password: hunter2`.
  /password["'`]?\s*:\s*["'`]?(?!(?:1password|argon2|base64|oauth2|pbkdf2|sha\d))(?=[^\s"'`/$<{]{6})[^\s"'`/$<{]{0,64}?(?:[a-z]\d|\d[a-z])/i,
  new RegExp(
    String.raw`(?:\bbearer\s+|(?:token|secret|api[\s_-]?key)["'\x60]?\s*[:=]\s*)["'\x60]?${KEY_VALUE}`,
    "i",
  ),
  // The password of `scheme://user:password@host`.
  /:\/\/[^\s/:@]*:(?![$<{[*]|\.{3})[^\s/?#@]+@/,
];

/** Catches obvious credentials only. A safety net, not a guarantee. */
export const looksSecret = (text: string) => SECRET_PATTERNS.some((pattern) => pattern.test(text));

// Not addresses: SSH remotes (`git@host`, `ssh://user@host`, `user@host:some/path`), versions
// (`lodash@4.17.21.patch`) and image scales (`logo@2x.png`).
const EMAIL =
  /(?<![\p{L}\p{N}._%+-]|ssh:\/\/)(?!git@)[\p{L}\p{N}._%+-]+@(?!\d+\.\d|\dx\.)(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}]|:[\w.~-]*\/)/giu;

export const hideEmails = (text: string) => text.replaceAll(EMAIL, "[email]");
