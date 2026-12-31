import type { AlertKind } from "./notificationContent.ts";

/** Android shows about 418 characters of an expanded notification. */
export const PREVIEW_CHARS = 400;
// Markdown is stripped from the head of a message only, so a huge one costs no more.
const SOURCE_CHARS = 4_000;

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const SENTENCE_END = /[.!?…。！？]["'”’)\]）」』]*\s*$/u;

/** Folds lines into one and cuts near `limit` characters, at a sentence or else a word end. */
export function cutPreview(text: string, limit: number = PREVIEW_CHARS): string {
  const line = text.slice(0, SOURCE_CHARS).replace(/\s+/g, " ").trim();
  if (Array.from(line).length <= limit) return line;
  let taken = "";
  let length = 0;
  let sentence = "";
  let sentenceLength = 0;
  for (const { segment } of words.segment(line)) {
    const size = Array.from(segment).length;
    // The ellipsis takes one of the characters.
    if (length + size > limit - 1) break;
    taken += segment;
    length += size;
    if (SENTENCE_END.test(taken)) {
      sentence = taken;
      sentenceLength = length;
    }
  }
  // A sentence that ends early would throw away most of the room.
  if (sentenceLength >= limit / 2) return `${sentence.trimEnd()}…`;
  // One unbroken run longer than the limit, such as a token or a URL.
  const cut =
    taken.trim() === ""
      ? Array.from(line)
          .slice(0, limit - 1)
          .join("")
      : taken;
  return `${cut.trimEnd()}…`;
}

/**
 * A thread's latest text as its notification shows it. A summary of long finished and failed
 * messages can replace the cut here; approvals and questions always keep their own words.
 */
export function notificationPreview(kind: AlertKind, text: string, limit: number): string {
  // A command must read as it will run, so it keeps every character.
  return cutPreview(kind === "approval" ? text : stripMarkdown(text), limit);
}

/** Markdown as the text it reads as. Code keeps its characters. */
function stripMarkdown(markdown: string): string {
  const code: Array<string> = [];
  const keep = (value: string) => `\u0000${code.push(value) - 1}\u0000`;
  return (
    markdown
      .slice(0, SOURCE_CHARS)
      .replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_, body: string) => keep(body))
      .replace(/`([^`\n]+)`/g, (_, body: string) => keep(body))
      .replace(/<!--[\s\S]*?-->/g, " ")
      // Images and links read as their text.
      .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
      .replace(/!?\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      .replace(/^ {0,3}\[[^\]]+\]:\s+\S+.*$/gm, " ")
      .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
      .replace(/<\/?[a-z][^>\n]*>/gi, " ")
      // Table rules, horizontal rules and setext underlines carry no words.
      .replace(/^[ \t]*[|:\-=*_ \t]*[-=*_]{3}[|:\-=*_ \t]*$/gm, " ")
      .replace(/^[ \t]*(?:>[ \t]*)+/gm, "")
      .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d{1,3}[.)])[ \t]+/gm, "")
      .replace(/^[ \t]*\[[ xX]\][ \t]+/gm, "")
      .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => row.replaceAll("|", " "))
      .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
      // Single marks only around whole words, so snake_case and globs keep theirs.
      .replace(/(?<![\p{L}\p{N}*_])([*_])(?=[^\s*_])([^\n]*?[^\s*_])\1(?![\p{L}\p{N}*_])/gu, "$2")
      .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1")
      .replace(/\u0000(\d+)\u0000/g, (_, index: string) => code[Number(index)] ?? "")
  );
}
