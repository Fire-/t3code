const encoder = new TextEncoder();

export const byteLength = (value: string) => encoder.encode(value).length;

/** One line: control characters, line separators and runs of whitespace become one space. */
export const singleLine = (value: string) =>
  value.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
