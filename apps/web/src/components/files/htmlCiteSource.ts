import { ASSISTANT_CITATION_CONTEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

/**
 * A strict cite of a sandboxed page quotes only text found in the page's HTML source, so a page
 * cannot put words in the reader's mouth by misreporting its selection. The source is reduced
 * to roughly what a browser renders, with a map back to source offsets for line numbers.
 */
export interface HtmlTextProjection {
  /** Tags, comments and non-rendered elements dropped, entities decoded, whitespace collapsed. */
  readonly text: string;
  /** The source offset of each `text` character. */
  readonly offsets: Int32Array;
  /** `text` without whitespace and lowercased, which survives CSS case and block breaks. */
  readonly key: string;
  /** The `text` index of each `key` character. */
  readonly keyIndex: Int32Array;
}

export interface HtmlCiteMatch {
  /** Source offsets `[start, end)` of the quote. */
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly quote: { readonly text: string; readonly prefix: string; readonly suffix: string };
}

// Their contents never render as page text.
const SKIPPED_ELEMENTS = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "title",
  "textarea",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);

// Every other tag reads as a break between words.
const INLINE_ELEMENTS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "big",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "nobr",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
  "wbr",
]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  middot: "\u00b7",
  bull: "\u2022",
  times: "\u00d7",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  deg: "\u00b0",
};

const ENTITY = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{0,31});?/y;
const TAG_NAME = /\/?([A-Za-z][A-Za-z0-9-]*)/y;

let entityDecoder: HTMLTextAreaElement | null = null;

function decodeEntity(name: string): string | null {
  if (name.startsWith("#")) {
    const code =
      name[1] === "x" || name[1] === "X"
        ? Number.parseInt(name.slice(2), 16)
        : Number.parseInt(name.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : null;
  }
  const known = NAMED_ENTITIES[name];
  if (known !== undefined) return known;
  if (typeof document === "undefined") return null;
  // A textarea's content is parsed as text, so this decodes without building any element.
  entityDecoder ??= document.createElement("textarea");
  entityDecoder.innerHTML = `&${name};`;
  const decoded = entityDecoder.value;
  return decoded === `&${name};` ? null : decoded;
}

function isWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 0xa0;
}

/** The index of the tag's closing `>`, skipping quoted attribute values. */
function findTagEnd(html: string, from: number): number {
  let previous = 0;
  for (let index = from; index < html.length; index += 1) {
    const code = html.charCodeAt(index);
    if (code === 62) return index;
    if ((code === 34 || code === 39) && previous === 61) {
      const close = html.indexOf(code === 34 ? '"' : "'", index + 1);
      if (close === -1) return html.length;
      index = close;
      previous = code;
      continue;
    }
    if (!isWhitespace(code)) previous = code;
  }
  return html.length;
}

export function projectHtmlText(html: string): HtmlTextProjection {
  const parts: string[] = [];
  const offsets: number[] = [];
  let pendingSpace = -1;
  const breakAt = (at: number) => {
    if (offsets.length > 0 && pendingSpace === -1) pendingSpace = at;
  };
  const push = (value: string, at: number) => {
    for (const character of value) {
      if (isWhitespace(character.charCodeAt(0))) {
        breakAt(at);
        continue;
      }
      if (pendingSpace !== -1) {
        parts.push(" ");
        offsets.push(pendingSpace);
        pendingSpace = -1;
      }
      parts.push(character);
      for (let unit = 0; unit < character.length; unit += 1) offsets.push(at);
    }
  };
  let index = 0;
  while (index < html.length) {
    const code = html.charCodeAt(index);
    if (code === 60) {
      if (html.startsWith("<!--", index)) {
        const close = html.indexOf("-->", index + 4);
        index = close === -1 ? html.length : close + 3;
        continue;
      }
      const next = html.charCodeAt(index + 1);
      const letter = (next >= 65 && next <= 90) || (next >= 97 && next <= 122);
      if (!letter && next !== 47 && next !== 33 && next !== 63) {
        push("<", index);
        index += 1;
        continue;
      }
      const end = findTagEnd(html, index + 1);
      TAG_NAME.lastIndex = index + 1;
      const name = TAG_NAME.exec(html)?.[1]?.toLowerCase() ?? "";
      if (!INLINE_ELEMENTS.has(name)) breakAt(index);
      index = end + 1;
      if (next !== 47 && SKIPPED_ELEMENTS.has(name) && html.charCodeAt(end - 1) !== 47) {
        const closing = new RegExp(`</${name}[\\s/>]`, "gi");
        closing.lastIndex = index;
        const close = closing.exec(html);
        index = close === null ? html.length : close.index;
      }
      continue;
    }
    if (code === 38) {
      ENTITY.lastIndex = index;
      const entity = ENTITY.exec(html);
      const decoded = entity === null ? null : decodeEntity(entity[1]!);
      if (entity !== null && decoded !== null) {
        push(decoded, index);
        index += entity[0].length;
        continue;
      }
    }
    const width = code >= 0xd800 && code <= 0xdbff && index + 1 < html.length ? 2 : 1;
    push(html.slice(index, index + width), index);
    index += width;
  }
  const text = parts.join("");
  const keyParts: string[] = [];
  const keyIndex: number[] = [];
  for (let position = 0; position < text.length; position += 1) {
    const character = text[position]!;
    if (character === " ") continue;
    const lower = character.toLowerCase();
    // Case folding that changes length would shift every later index.
    keyParts.push(lower.length === 1 ? lower : character);
    keyIndex.push(position);
  }
  return {
    text,
    offsets: Int32Array.from(offsets),
    key: keyParts.join(""),
    keyIndex: Int32Array.from(keyIndex),
  };
}

function toKey(value: string): string {
  let key = "";
  for (let position = 0; position < value.length; position += 1) {
    const character = value[position]!;
    if (isWhitespace(character.charCodeAt(0))) continue;
    const lower = character.toLowerCase();
    key += lower.length === 1 ? lower : character;
  }
  return key;
}

const CONTEXT_KEY_LENGTH = 32;
const MAX_CANDIDATES = 1_000;

function commonSuffixLength(left: string, right: string): number {
  let length = 0;
  while (
    length < left.length &&
    length < right.length &&
    left[left.length - 1 - length] === right[right.length - 1 - length]
  ) {
    length += 1;
  }
  return length;
}

function commonPrefixLength(left: string, right: string): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) {
    length += 1;
  }
  return length;
}

/**
 * Finds the reported selection in the projected source. The page's own context only picks among
 * repeats of a quote; the quote and its context always come from the source.
 */
export function matchHtmlCiteQuote(
  projection: HtmlTextProjection,
  selection: { readonly text: string; readonly before: string; readonly after: string },
): HtmlCiteMatch | null {
  const quoteKey = toKey(selection.text);
  if (quoteKey.length === 0) return null;
  const beforeKey = toKey(selection.before).slice(-CONTEXT_KEY_LENGTH);
  const afterKey = toKey(selection.after).slice(0, CONTEXT_KEY_LENGTH);
  const { key } = projection;
  let best = -1;
  let bestScore = -1;
  let candidates = 0;
  for (
    let at = key.indexOf(quoteKey);
    at !== -1 && candidates < MAX_CANDIDATES;
    at = key.indexOf(quoteKey, at + 1)
  ) {
    candidates += 1;
    const score =
      commonSuffixLength(key.slice(Math.max(0, at - CONTEXT_KEY_LENGTH), at), beforeKey) +
      commonPrefixLength(
        key.slice(at + quoteKey.length, at + quoteKey.length + CONTEXT_KEY_LENGTH),
        afterKey,
      );
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
  }
  if (best === -1) return null;
  const textStart = projection.keyIndex[best]!;
  const textEnd = projection.keyIndex[best + quoteKey.length - 1]! + 1;
  const { text } = projection;
  let prefixStart = Math.max(0, textStart - ASSISTANT_CITATION_CONTEXT_LENGTH);
  let suffixEnd = Math.min(text.length, textEnd + ASSISTANT_CITATION_CONTEXT_LENGTH);
  if (splitsSurrogatePair(text, prefixStart)) prefixStart += 1;
  if (splitsSurrogatePair(text, suffixEnd)) suffixEnd -= 1;
  return {
    sourceStart: projection.offsets[textStart]!,
    sourceEnd: projection.offsets[textEnd - 1]! + 1,
    quote: {
      text: text.slice(textStart, textEnd),
      prefix: text.slice(prefixStart, textStart),
      suffix: text.slice(textEnd, suffixEnd),
    },
  };
}

const EXCERPT_CONTEXT = 120;
const EXCERPT_LINE_LENGTH = 2_000;

/**
 * File text for a cite's line excerpt: blank lines up to `startLine`, then the cited lines.
 * HTML lines can hold whole inline images, so each keeps only the quote and a little around it.
 */
export function htmlCiteExcerpt(
  source: string,
  sourceStart: number,
  sourceEnd: number,
  startLine: number,
): string {
  const first = source.lastIndexOf("\n", sourceStart - 1) + 1;
  const last = source.indexOf("\n", Math.max(sourceStart, sourceEnd - 1));
  const lines = source.slice(first, last === -1 ? source.length : last).split("\n");
  let lineStart = first;
  const excerpt = lines.map((line, index) => {
    const start = lineStart;
    lineStart += line.length + 1;
    const end = start + (line.endsWith("\r") ? line.length - 1 : line.length);
    const from = index === 0 ? Math.max(start, sourceStart - EXCERPT_CONTEXT) : start;
    let to = index === lines.length - 1 ? Math.min(end, sourceEnd + EXCERPT_CONTEXT) : end;
    to = Math.min(to, from + EXCERPT_LINE_LENGTH);
    return `${from > start ? "… " : ""}${source.slice(from, to)}${to < end ? " …" : ""}`;
  });
  return "\n".repeat(Math.max(0, startLine - 1)) + excerpt.join("\n");
}
