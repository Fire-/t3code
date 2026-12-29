import type { LinkPreview } from "@t3tools/contracts/linkPreview";
import { sanitizeLinkedPrompt } from "@t3tools/shared/promptLinks";

import { decodeHtmlAttribute } from "../project/ProjectFaviconResolver.ts";

const MAX_TITLE_LENGTH = 300;
const MAX_DESCRIPTION_LENGTH = 1_000;
const MAX_SITE_NAME_LENGTH = 100;
const MAX_IMAGE_URL_LENGTH = 2_048;
const MAX_TAG_LENGTH = 16_384;

// Their contents are not markup, so a tag written inside one is not read.
const RAW_TEXT_TAGS: ReadonlySet<string> = new Set(["script", "style", "noscript", "template"]);
const TAG_NAME = /\/?[a-z][a-z\d]*/iy;
// The value is optional so a long run of letters is consumed once, not retried from each letter.
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function tagEnd(html: string, start: number): number {
  let quote = "";
  for (let index = start; index < html.length; index++) {
    const character = html[index]!;
    if (quote !== "") {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") quote = character;
    else if (character === ">") return index;
  }
  return -1;
}

function readAttributes(tag: string): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  for (const [, name, double, single, bare] of tag.matchAll(ATTRIBUTE)) {
    const key = name!.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, double ?? single ?? bare ?? "");
  }
  return attributes;
}

/**
 * The `<meta>` values and `<title>` of a page's head. The page is untrusted and may be cut off, so
 * this only ever moves forward: each character is looked at a fixed number of times.
 */
function readHead(html: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const add = (key: string, value: string) => {
    if (value.trim() !== "" && !found.has(key)) found.set(key, value);
  };
  let at = html.indexOf("<");
  while (at !== -1) {
    if (html.startsWith("<!--", at)) {
      const end = html.indexOf("-->", at + 4);
      if (end === -1) break;
      at = html.indexOf("<", end);
      continue;
    }
    TAG_NAME.lastIndex = at + 1;
    const name = TAG_NAME.exec(html)?.[0].toLowerCase();
    if (name === undefined) {
      at = html.indexOf("<", at + 1);
      continue;
    }
    if (name === "/head" || name === "body") break;
    const end = tagEnd(html, at + 1);
    if (end === -1) break;
    if (name === "title" || RAW_TEXT_TAGS.has(name)) {
      const closing = new RegExp(`</${name}`, "gi");
      closing.lastIndex = end;
      const close = closing.exec(html);
      if (close === null) break;
      if (name === "title") add("title", html.slice(end + 1, close.index));
      at = html.indexOf("<", close.index + 1);
      continue;
    }
    if (name === "meta" && end - at <= MAX_TAG_LENGTH) {
      const attributes = readAttributes(html.slice(at, end));
      const key = attributes.get("property") ?? attributes.get("name");
      const content = attributes.get("content");
      if (key !== undefined && content !== undefined) add(`meta:${key.toLowerCase()}`, content);
    }
    at = html.indexOf("<", end);
  }
  return found;
}

function plainText(value: string | undefined, maxLength: number): string | null {
  if (value === undefined) return null;
  // Cut before cleaning, so the work is bounded by what is kept.
  const decoded = decodeHtmlAttribute(value.slice(0, maxLength * 8), true);
  const text = sanitizeLinkedPrompt(decoded).text.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  const characters = Array.from(text);
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join("")}…` : text;
}

function secureImageUrl(value: string | undefined, pageUrl: URL): string | null {
  if (value === undefined || value.length > MAX_IMAGE_URL_LENGTH) return null;
  const source = decodeHtmlAttribute(value, true).trim();
  if (!URL.canParse(source, pageUrl.href)) return null;
  const url = new URL(source, pageUrl.href);
  return url.protocol === "https:" && url.username === "" && url.password === "" ? url.href : null;
}

/** What a page's head says about it: Open Graph first, then Twitter cards, then plain HTML. */
export function readLinkMetadata(html: string, pageUrl: URL): LinkPreview {
  const head = readHead(html);
  const first = (...keys: ReadonlyArray<string>) => {
    for (const key of keys) {
      const value = head.get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  return {
    title: plainText(first("meta:og:title", "meta:twitter:title", "title"), MAX_TITLE_LENGTH),
    description: plainText(
      first("meta:og:description", "meta:twitter:description", "meta:description"),
      MAX_DESCRIPTION_LENGTH,
    ),
    siteName: plainText(first("meta:og:site_name"), MAX_SITE_NAME_LENGTH),
    imageUrl: secureImageUrl(
      first(
        "meta:og:image:secure_url",
        "meta:og:image",
        "meta:og:image:url",
        "meta:twitter:image",
        "meta:twitter:image:src",
      ),
      pageUrl,
    ),
  };
}
