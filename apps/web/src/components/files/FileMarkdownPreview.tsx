import { use, useState } from "react";
import type { Element, Nodes, Root } from "hast";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import ChatMarkdown from "~/components/ChatMarkdown";
import { MarkdownFindContext } from "~/components/chat/markdownFindContext";
import { addMarkdownSourceOffsets } from "~/components/chat/markdownSourceOffsets";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import {
  markdownSourceBlocks,
  type MarkdownSourceBlock,
} from "@t3tools/shared/markdownSourceBlocks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import type { MarkdownPiece } from "./markdownPieces";

/** The folder a Markdown file's relative links and images resolve from. */
export function fileMarkdownBaseDir(cwd: string, relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const lastSeparator = isWindowsAbsolutePath(cwd)
    ? Math.max(slash, relativePath.lastIndexOf("\\"))
    : slash;
  return lastSeparator >= 0
    ? resolvePathLinkTarget(relativePath.slice(0, lastSeparator + 1), cwd)
    : cwd;
}

let fileBlocks: { text: string; blocks: ReadonlyArray<MarkdownSourceBlock> } | undefined;

/** The file's source blocks, parsed once per file text rather than once per piece. */
function fileSourceBlocks(text: string): ReadonlyArray<MarkdownSourceBlock> {
  if (fileBlocks?.text !== text) fileBlocks = { text, blocks: markdownSourceBlocks(text) };
  return fileBlocks.blocks;
}

/** Where each piece's last tagged block ends in the file, so the piece after it pairs from there. */
const pieceSourceEnds = new WeakMap<MarkdownPiece, number>();

function shiftPositions(node: Nodes, delta: number) {
  const { position } = node;
  if (position?.start.offset !== undefined && position.end.offset !== undefined) {
    node.position = {
      start: { ...position.start, offset: position.start.offset + delta },
      end: { ...position.end, offset: position.end.offset + delta },
    };
  }
  if ("children" in node) for (const child of node.children) shiftPositions(child, delta);
}

/**
 * A copy of the piece's tree whose blocks carry their file offsets, so a selection can cite the
 * file's lines. A piece's `source` spans only what Words gave positions, often none of its
 * paragraphs or headings, so blocks pair against the whole file from where the piece before
 * this one ended.
 */
function withSourceOffsets(
  tree: Root,
  piece: MarkdownPiece,
  previous: MarkdownPiece | undefined,
  fileText: string,
): Root {
  const after = previous === undefined ? 0 : (pieceSourceEnds.get(previous) ?? 0);
  const blocks = fileSourceBlocks(fileText).filter((block) => block.start >= after);
  const stamped = structuredClone(tree);
  // Positions in a piece count from `piece.start`; pairing compares them with file offsets.
  shiftPositions(stamped, piece.start);
  addMarkdownSourceOffsets(stamped, fileText, blocks);
  shiftPositions(stamped, -piece.start);
  let end: number | undefined;
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const value = Number(child.properties.dataSourceEnd);
      if (Number.isFinite(value)) end = Math.max(end ?? 0, value);
      visit(child);
    }
  };
  visit(stamped);
  if (end !== undefined) pieceSourceEnds.set(piece, end);
  return stamped;
}

/** One piece of a Markdown file; task offsets are file offsets. */
export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly piece: MarkdownPiece;
  /** The piece before this one, whose blocks this piece's pairing starts after. */
  readonly previous?: MarkdownPiece | undefined;
  /** The whole file, which the piece's source offsets count into. */
  readonly fileText: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { piece, onTaskListChange } = props;
  const found = use(MarkdownFindContext) ? piece.findTree : piece.tree;
  const next = withSourceOffsets(found, piece, props.previous, props.fileText);
  // Every edit makes the pieces again. Keeping a tree that came out the same leaves the
  // piece's DOM alone, and with it the reader's selection.
  const [tree, setTree] = useState(next);
  if (tree !== next && JSON.stringify(tree) !== JSON.stringify(next)) setTree(next);

  return (
    <ChatMarkdown
      text={piece.source}
      tree={tree}
      cwd={props.cwd}
      imageBaseDir={fileMarkdownBaseDir(props.cwd, props.relativePath)}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
      className="mx-auto max-w-4xl px-6"
      onTaskListChange={
        onTaskListChange &&
        (({ markerOffset, checked }) =>
          onTaskListChange({ markerOffset: piece.start + markerOffset, checked }))
      }
    />
  );
}
