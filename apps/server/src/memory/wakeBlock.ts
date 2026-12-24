import { MEMORY_BLOCK_MAX_BYTES } from "@t3tools/contracts/memory";
import { byteLength, singleLine } from "@t3tools/shared/memoryText";

import { clipBytes } from "./memoryText.ts";

const GLOBAL_MAX_BYTES = 700;
const PROJECT_MAX_BYTES = 900;
const TIMELINE_MAX_BYTES = 1_700;
const OTHERS_MAX_BYTES = 500;
const OTHERS_TEXT_MAX_BYTES = 110;
const OTHERS_NAME_MAX_BYTES = 24;
const PROJECT_NAME_MAX_BYTES = 64;

const INTRO =
  "Notes from earlier threads, fixed when this one began. They may be stale; the user's request wins. Save lasting facts with memory_write. More: memory_search.";

export interface WakeFact {
  /** `F12` */
  readonly id: string;
  readonly text: string;
}

export interface WakeNode {
  readonly start: number;
  readonly span: number;
  readonly state: "pending" | "ready" | "deleted";
  readonly text: string | null;
  /** YYYY-MM-DD */
  readonly firstDate: string;
  readonly lastDate: string;
}

interface OtherProject {
  readonly projectNo: number;
  readonly name: string;
  readonly latest: WakeNode;
}

export interface WakeInput {
  readonly projectName: string;
  /** Both lists: active only, ordered pinned, updated_at, fact_no, all descending. */
  readonly globalFacts: ReadonlyArray<WakeFact>;
  readonly projectFacts: ReadonlyArray<WakeFact>;
  readonly leafCount: number;
  readonly nodes: ReadonlyArray<WakeNode>;
  /** At most three, newest first. */
  readonly otherProjects: ReadonlyArray<OtherProject>;
}

const lineBytes = (lines: ReadonlyArray<string>) =>
  lines.reduce((total, line) => total + byteLength(line) + 1, 0);

/** One line that cannot close the block or open another tag. */
const inline = (value: string) => singleLine(value).replaceAll("<", "‹").replaceAll(">", "›");

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** `year` is the newest year in the block, never the current date, so the text cannot age. */
function dateRange(first: string, last: string, year: string): string {
  const parts = (date: string) => {
    const [y = "", m = "1", d = "1"] = date.split("-");
    return { y, month: MONTHS[Number(m) - 1] ?? m, day: Number(d) };
  };
  const a = parts(first);
  const b = parts(last);
  if (a.y !== b.y) return `${a.month} ${a.y}–${b.month} ${b.y}`;
  const range =
    first === last
      ? `${a.month} ${a.day}`
      : a.month === b.month
        ? `${a.month} ${a.day}–${b.day}`
        : `${a.month} ${a.day}–${b.month} ${b.day}`;
  return a.y === year ? range : `${range}, ${a.y}`;
}

const factNumber = (id: string) => Number(id.slice(1));

/** Facts win space in the given order but print by id, so a new one leaves earlier lines alone. */
function packFacts(headings: ReadonlyArray<string>, facts: ReadonlyArray<WakeFact>, max: number) {
  let used = lineBytes(headings);
  const kept: Array<{ readonly no: number; readonly line: string }> = [];
  for (const fact of facts) {
    const line = `- ${fact.id}: ${inline(fact.text)}`;
    const size = byteLength(line) + 1;
    if (used + size > max) continue;
    used += size;
    kept.push({ no: factNumber(fact.id), line });
  }
  if (kept.length === 0) return [];
  return [...headings, ...kept.toSorted((a, b) => a.no - b.no).map(({ line }) => line)];
}

/** Picks timeline nodes, oldest first, so recent threads get a line each and older ones share. */
export function chooseCover(
  nodes: ReadonlyArray<WakeNode>,
  leafCount: number,
  max: number,
  render: (node: WakeNode) => string,
): ReadonlyArray<WakeNode> {
  const byKey = new Map(nodes.map((node) => [`${node.start}+${node.span}`, node]));
  const size = (node: WakeNode) => byteLength(render(node)) + 1;
  const total = (list: ReadonlyArray<WakeNode>) => list.reduce((sum, node) => sum + size(node), 0);

  const expand = (start: number, span: number): ReadonlyArray<WakeNode> => {
    const node = byKey.get(`${start}+${span}`);
    if (node?.state === "ready") return [node];
    if (node?.state === "deleted" || span === 1) return [];
    return [...expand(start, span / 2), ...expand(start + span / 2, span / 2)];
  };
  // Callers load only nearby nodes, so an old half can be absent. Splitting would then drop it.
  const loaded = (start: number, span: number): boolean => {
    const state = byKey.get(`${start}+${span}`)?.state;
    if (state === "ready" || state === "deleted") return true;
    return span > 1 && loaded(start, span / 2) && loaded(start + span / 2, span / 2);
  };
  const children = ({ start, span }: WakeNode) => {
    const half = span / 2;
    if (!loaded(start, half) || !loaded(start + half, half)) return [];
    return [...expand(start, half), ...expand(start + half, half)];
  };

  let cover: Array<WakeNode> = [];
  let start = 0;
  for (let span = 2 ** Math.floor(Math.log2(Math.max(leafCount, 1))); span >= 1; span /= 2) {
    if (start + span > leafCount) continue;
    cover.push(...expand(start, span));
    start += span;
  }
  let used = total(cover);
  while (used > max) {
    const oldest = cover.shift();
    if (oldest === undefined) return [];
    used -= size(oldest);
  }

  const blocked = new Set<WakeNode>();
  while (true) {
    let best: WakeNode | undefined;
    for (const node of cover) {
      if (node.span === 1 || blocked.has(node)) continue;
      // Compares span / age without rounding. Later nodes win ties.
      if (
        best === undefined ||
        node.span * (leafCount - best.start) >= best.span * (leafCount - node.start)
      )
        best = node;
    }
    if (best === undefined) return cover;
    const split = children(best);
    const next = used - size(best) + total(split);
    if (split.length === 0 || next > max) {
      blocked.add(best);
      continue;
    }
    cover = cover.flatMap((node) => (node === best ? split : [node]));
    used = next;
  }
}

function packTimeline(input: WakeInput, projectName: string): ReadonlyArray<string> {
  const newest = [...input.nodes, ...input.otherProjects.map(({ latest }) => latest)]
    .map((node) => node.lastDate)
    .toSorted()
    .at(-1);
  if (newest === undefined) return [];
  const year = newest.slice(0, 4);
  const title = "## Recent Timeline";

  const others = ["[other projects]"];
  for (const { projectNo, name, latest } of input.otherProjects) {
    const line = `- P${projectNo}:N${latest.start}+1 ${clipBytes(inline(name), OTHERS_NAME_MAX_BYTES)} (${dateRange(latest.lastDate, latest.lastDate, year)}): ${clipBytes(inline(latest.text ?? ""), OTHERS_TEXT_MAX_BYTES)}`;
    if (lineBytes([...others, line]) <= OTHERS_MAX_BYTES) others.push(line);
  }
  const othersShown = others.length > 1 ? others : [];

  const heading = `[project: ${projectName}]`;
  const render = (node: WakeNode) =>
    `- N${node.start}+${node.span} (${dateRange(node.firstDate, node.lastDate, year)}): ${inline(node.text ?? "")}`;
  const left = TIMELINE_MAX_BYTES - lineBytes([title, heading, ...othersShown]);
  const own = chooseCover(input.nodes, input.leafCount, left, render).map(render);
  if (own.length === 0 && othersShown.length === 0) return [];
  return [title, ...(own.length === 0 ? [] : [heading, ...own]), ...othersShown];
}

/**
 * The note a new thread starts with. The same memory always gives the same bytes: no date, counter,
 * thread id or model name, so providers can reuse their prompt cache across threads. Undefined
 * means "leave memory out"; it is a guard, because the limits above already add up.
 */
export function renderWakeBlock(input: WakeInput): string | undefined {
  const projectName = clipBytes(inline(input.projectName), PROJECT_NAME_MAX_BYTES);
  const global = packFacts(["## Facts", "[global]"], input.globalFacts, GLOBAL_MAX_BYTES);
  const project = packFacts(
    [...(global.length === 0 ? ["## Facts"] : []), `[project: ${projectName}]`],
    input.projectFacts,
    PROJECT_MAX_BYTES,
  );
  const block = [
    "<t3_memory>",
    INTRO,
    ...global,
    ...project,
    ...packTimeline(input, projectName),
    "</t3_memory>",
  ].join("\n");
  return byteLength(block) <= MEMORY_BLOCK_MAX_BYTES ? block : undefined;
}

/** Ids of the facts that won a line. Fact text is one escaped line, so it cannot fake one. */
export const shownFactIds = (block: string): ReadonlySet<string> =>
  new Set([...block.matchAll(/^- (F\d+): /gm)].map(([, id]) => id!));

/** Blanks the named facts in a stored block and leaves every other byte alone. */
export const withoutFacts = (block: string, ids: ReadonlySet<string>) =>
  block.replaceAll(/^- (F\d+): .*$/gm, (line, id: string) =>
    ids.has(id) ? `- ${id}: [removed]` : line,
  );
