const encoder = new TextEncoder();

export const byteLength = (value: string) => encoder.encode(value).length;

/** One line: control characters, line separators and runs of whitespace become one space. */
export const singleLine = (value: string) =>
  value.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();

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

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\bgh[opsur]_\w{16,}/,
  /\bgithub_pat_\w{16,}/,
  /\bsk-[\w-]{16,}/,
  /\bxox[a-z]-[\w-]{8,}/,
  /\bAKIA[0-9A-Z]{12,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}/,
  // A placeholder such as `token=$TOKEN` or `password=<yours>` is not a value.
  /(?:password|token)\s*=\s*["']?[^\s"'$<{]/i,
];

/** Catches obvious credentials only. A safety net, not a guarantee. */
export const looksSecret = (text: string) => SECRET_PATTERNS.some((pattern) => pattern.test(text));
