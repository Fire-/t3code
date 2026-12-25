import { use, useState } from "react";
import type { Root } from "hast";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import ChatMarkdown from "~/components/ChatMarkdown";
import { MarkdownFindContext } from "~/components/chat/markdownFindContext";
import { addMarkdownSourceOffsets } from "~/components/chat/markdownSourceOffsets";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { markdownSourceBlocks } from "@t3tools/shared/markdownSourceBlocks";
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

/** A copy of `tree` whose blocks carry their file offsets, so a selection can cite the file's lines. */
function withSourceOffsets(tree: Root, source: string, start: number): Root {
  const stamped = structuredClone(tree);
  addMarkdownSourceOffsets(stamped, source, markdownSourceBlocks(source), start);
  return stamped;
}

/** One piece of a Markdown file; task offsets are file offsets. */
export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly piece: MarkdownPiece;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { piece, onTaskListChange } = props;
  const found = use(MarkdownFindContext) ? piece.findTree : piece.tree;
  const next = withSourceOffsets(found, piece.source, piece.start);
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
