import { type MemoryNodeRef } from "@t3tools/contracts/memory";

export interface NodeRange {
  readonly start: number;
  readonly span: number;
}

/** Parents whose second half ends at this leaf, smallest first. */
export function completedParents(leaf: number): ReadonlyArray<NodeRange> {
  const parents: Array<NodeRange> = [];
  for (let span = 2; (leaf + 1) % span === 0; span *= 2) {
    parents.push({ start: leaf + 1 - span, span });
  }
  return parents;
}

/** The fewest nodes that cover every leaf, oldest first. For 24 leaves: `N0+16`, `N16+8`. */
export function topRanges(leafCount: number): ReadonlyArray<NodeRange> {
  const ranges: Array<NodeRange> = [];
  let start = 0;
  for (let span = 2 ** Math.floor(Math.log2(Math.max(leafCount, 1))); span >= 1; span /= 2) {
    if (start + span > leafCount) continue;
    ranges.push({ start, span });
    start += span;
  }
  return ranges;
}

/** `N8+4`, or `P3:N8+4` for a project named by its number. */
export const nodeRef = ({ start, span }: NodeRange, projectNo?: number) =>
  `${projectNo === undefined ? "" : `P${projectNo}:`}N${start}+${span}`;

/** Reads what `MemoryNodeRef` accepts. A range that is no node of the tree is simply not found. */
export function parseNodeRef(ref: MemoryNodeRef): NodeRange & { readonly projectNo?: number } {
  const [span = 0, start = 0, projectNo] = ref.match(/\d+/g)!.map(Number).toReversed();
  return { start, span, ...(projectNo === undefined ? {} : { projectNo }) };
}
