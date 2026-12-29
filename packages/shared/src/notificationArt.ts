import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { threadSymbolPicturePath, type ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import type { WebPushArt } from "@t3tools/contracts/webPush";
import * as Lucide from "lucide";

import { PROJECT_ICON_COLORS } from "./mobileTheme.ts";
import { countProjectMonogramGraphemes } from "./projectMonogram.ts";

type IconNodes = Lucide.IconNode;

// The named exports, unlike `Lucide.icons`, still hold renamed icons such as `code-2`.
const exportsByName: Record<string, unknown> = Lucide;

function lucideNodes(name: string): IconNodes | undefined {
  const key = name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const nodes = exportsByName[key];
  return Array.isArray(nodes) ? (nodes as IconNodes) : undefined;
}

const isLucideIconName = (name: string): boolean => lucideNodes(name) !== undefined;

function shapePath(tag: string, attrs: IconNodes[number][1]): string {
  const read = (key: string) => Number(attrs[key] ?? 0);
  if (tag === "path") return String(attrs.d);
  if (tag === "line") return `M${read("x1")} ${read("y1")}L${read("x2")} ${read("y2")}`;
  if (tag === "polyline" || tag === "polygon") {
    return `M${String(attrs.points)}${tag === "polygon" ? "Z" : ""}`;
  }
  if (tag === "circle" || tag === "ellipse") {
    const rx = read(tag === "circle" ? "r" : "rx");
    const ry = read(tag === "circle" ? "r" : "ry");
    const left = read("cx") - rx;
    return `M${left} ${read("cy")}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;
  }
  // rect, the last shape Lucide uses
  const x = read("x");
  const y = read("y");
  const width = read("width");
  const height = read("height");
  const r = read("rx") || read("ry");
  if (r === 0) return `M${x} ${y}h${width}v${height}h${-width}Z`;
  const arc = (dx: number, dy: number) => `a${r} ${r} 0 0 1 ${dx} ${dy}`;
  return `M${x + r} ${y}h${width - 2 * r}${arc(r, r)}v${height - 2 * r}${arc(-r, r)}h${2 * r - width}${arc(-r, -r)}v${2 * r - height}${arc(r, -r)}Z`;
}

type Mark = Omit<WebPushArt, "status">;

function markOf(icon: ThreadSymbol | ProjectIconOverride): Mark | undefined {
  if (icon.kind === "emoji") return { emoji: icon.emoji };
  const color = PROJECT_ICON_COLORS[icon.color];
  if (icon.kind === "monogram") return { color, letters: icon.text };
  const nodes = lucideNodes(icon.name);
  if (nodes === undefined) return undefined;
  const dots = nodes.filter(([, attrs]) => attrs.fill === "currentColor");
  return {
    color,
    outline: nodes.map(([tag, attrs]) => shapePath(tag, attrs)),
    ...(dots.length === 0 ? {} : { dots: dots.map(([tag, attrs]) => shapePath(tag, attrs)) }),
  };
}

/** Why the schema's symbol still cannot be saved, or null when it can. */
export function threadSymbolProblem(
  symbol: ThreadSymbol,
  segmenter?: Intl.Segmenter,
): string | null {
  if (symbol.kind === "lucide") {
    return isLucideIconName(symbol.name)
      ? null
      : `There is no Lucide icon named "${symbol.name}". Use a name from lucide.dev, such as flame or rocket.`;
  }
  return countProjectMonogramGraphemes(symbol.text, segmenter) <= 2
    ? null
    : "Symbol letters must be at most two characters.";
}

/**
 * The art for one notification: the thread's symbol, else its project's icon, else nothing, which
 * draws as the T3 letters.
 */
export function notificationArt(input: {
  readonly status: WebPushArt["status"];
  readonly symbol: ThreadSymbol | null | undefined;
  readonly projectIcon: ProjectIconOverride | null | undefined;
}): WebPushArt {
  const { status, symbol, projectIcon } = input;
  if (symbol?.picture !== undefined) {
    // A picture has no outline, so the small badge takes the letters or T3.
    return {
      status,
      color: PROJECT_ICON_COLORS[symbol.color],
      picture: threadSymbolPicturePath(symbol.picture),
      ...(symbol.kind === "monogram" ? { letters: symbol.text } : {}),
    };
  }
  const mark = (symbol && markOf(symbol)) || (projectIcon && markOf(projectIcon)) || {};
  return { status, ...mark };
}
