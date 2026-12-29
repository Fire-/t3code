import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { retainWatchedThread } from "../../lib/watchedThreads";

/** Tells the server this thread is on screen, so devices elsewhere need not be pushed. */
export function ThreadWatchSignal({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const view = useOwnerWindow();
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds this view's entry in the watched registry until unmount.
  useEffect(
    () => retainWatchedThread(environmentId, threadId, view),
    [environmentId, threadId, view],
  );
  return null;
}
