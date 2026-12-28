import type { PhrasingContent, Root, RootContent } from "mdast";

import { scanRawHtmlAnchors } from "./markdownRawHtmlAnchors.ts";
import { githubHeadingSlug } from "./markdownStreamBlocks.ts";
import { mediaKindFromPath } from "./mediaPreview.ts";

/** An Obsidian internal link, `[[Note#Heading|alias]]`, or embed, `![[image.png|300]]`. */
export interface Wikilink {
  readonly index: number;
  readonly written: string;
  /** A percent-encoded relative path, with `.md` added when the target names no file type. */
  readonly url: string;
  readonly label: string;
  readonly image: boolean;
  readonly width?: number;
  readonly height?: number;
}

const WIKILINK = /!?\[\[([^[\]|\r\n]+)(?:\|([^[\]\r\n]*))?\]\]/g;
// Characters Obsidian forbids in links or names. They also mark shell tests, code and URLs.
const NOT_A_TARGET = /^[\s/~]|\s$|[\\:<>"*]/;
const NUMBER_LIST = /^[-+\d.\s]+,[-+\d.,\s]*$/;
// `Release v1.2` and `V4.1 Flash` name notes, so a file type starts with a letter.
const FILE_TYPE = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const IMAGE_SIZE = /^(\d{1,5})(?:x(\d{1,5}))?$/;

const encodePath = (path: string) => path.replace(/[%?\s`^{}]/g, encodeURIComponent);

export function matchWikilinks(value: string): Wikilink[] {
  if (!value.includes("[[")) return [];
  const links: Wikilink[] = [];
  for (const match of value.matchAll(WIKILINK)) {
    const written = match[0];
    const target = match[1]!;
    const alias = match[2]?.trim();
    if (NOT_A_TARGET.test(target) || NUMBER_LIST.test(target)) continue;
    const [name = "", ...headings] = target.split("#").map((part) => part.trim());
    const heading = headings.at(-1);
    if (!name && !heading) continue;
    const path = !name || FILE_TYPE.test(name) ? name : `${name}.md`;
    const image = written.startsWith("!") && mediaKindFromPath(path) === "image";
    const size = image && alias ? IMAGE_SIZE.exec(alias) : null;
    const hash = !heading
      ? ""
      : `#${heading.startsWith("^") ? heading : githubHeadingSlug(heading)}`;
    links.push({
      index: match.index,
      written,
      url: encodePath(path) + hash,
      label:
        (size ? undefined : alias) || [name, ...headings].filter((part) => part !== "").join(" > "),
      image,
      ...(size ? { width: Number(size[1]) } : {}),
      ...(size?.[2] ? { height: Number(size[2]) } : {}),
    });
  }
  return links;
}

const ESCAPED_BRACKET = String.raw`\\\[|&(?:#0*91|#x0*5b|lbrack|lsqb);`;
const SOURCE_BRACKET = new RegExp(`(${ESCAPED_BRACKET})|\\\\[!-/:-@\\\\-\`{-~]|\\[`, "gi");

/** Whether each `[` of a text node was escaped, or null when `source` is not that text's source. */
function escapedBrackets(value: string, source: string): boolean[] | null {
  const escaped: boolean[] = [];
  for (const match of source.matchAll(SOURCE_BRACKET)) {
    if (match[1] !== undefined) escaped.push(true);
    else if (match[0] === "[") escaped.push(false);
  }
  return escaped.length === value.split("[").length - 1 ? escaped : null;
}

/** Links Obsidian's `[[…]]` in prose. Clients resolve the target and dim one that is missing. */
export function remarkObsidianWikilinks() {
  return (tree: Root, file: unknown) => {
    const source = String(file).replace(/^\uFEFF/, "");
    const { insideAnchor } = scanRawHtmlAnchors("html")(tree);
    const visit = (node: Root | RootContent) => {
      if (!("children" in node) || node.type === "link" || node.type === "linkReference") return;
      node.children = node.children.flatMap((child): typeof node.children => {
        if (child.type !== "text") {
          visit(child);
          return [child];
        }
        const links = matchWikilinks(child.value);
        if (links.length === 0 || insideAnchor(child)) return [child];
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        const escaped =
          start === undefined || end === undefined
            ? null
            : escapedBrackets(child.value, source.slice(start, end));
        const parts: PhrasingContent[] = [];
        let offset = 0;
        for (const link of links) {
          const bracket = child.value.slice(0, link.index).split("[").length - 1;
          if (escaped?.[bracket] || escaped?.[bracket + 1]) continue;
          if (link.index > offset)
            parts.push({ type: "text", value: child.value.slice(offset, link.index) });
          const { written, url, label, image, width, height } = link;
          const data = {
            hProperties: {
              dataWikilink: written,
              ...(width === undefined ? {} : { width }),
              ...(height === undefined ? {} : { height }),
            },
          };
          parts.push(
            image
              ? { type: "image", url, alt: label, data }
              : { type: "link", url, children: [{ type: "text", value: label }], data },
          );
          offset = link.index + written.length;
        }
        if (offset === 0) return [child];
        if (offset < child.value.length)
          parts.push({ type: "text", value: child.value.slice(offset) });
        return parts;
      });
    };
    visit(tree);
  };
}

const BRACKET_SPLIT = "\uE000";
const ESCAPED_PAIR = new RegExp(
  `(?<!\\\\)((?:\\\\\\\\)*)(${ESCAPED_BRACKET})(?=\\[|${ESCAPED_BRACKET})|\\[(?=${ESCAPED_BRACKET})`,
  "gi",
);

/**
 * `source` with a mark inside each `[[` that an escape wrote, for a parser whose text carries no
 * source positions. Null when there is none, which is almost always.
 */
export function splitEscapedWikilinks(source: string): string | null {
  if (!source.includes("]]")) return null;
  const marked = source.replace(ESCAPED_PAIR, (pair) => pair + BRACKET_SPLIT);
  return marked === source ? null : marked;
}

export const joinEscapedWikilinks = (text: string) => text.replaceAll(BRACKET_SPLIT, "");
