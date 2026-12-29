import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useEffectEvent } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { serviceWorkerSupported } from "../../serviceWorker";
import { takeComposerRequest } from "../../sharing/shareInbox";

/**
 * Picks up what the service worker left for this thread's composer: a notification reply it
 * could not send, or just a request to focus.
 */
export function NotificationComposerRequest(props: {
  readonly threadRef: ScopedThreadRef;
  readonly focusComposer: () => void;
}) {
  const { environmentId, threadId } = props.threadRef;
  const apply = useEffectEvent((text: string | null) => {
    if (text !== null) {
      const drafts = useComposerDraftStore.getState();
      const draft = drafts.getComposerDraft(props.threadRef)?.prompt ?? "";
      drafts.setPrompt(props.threadRef, draft === "" ? text : `${draft}\n${text}`);
    }
    props.focusComposer();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the service worker and drains its IndexedDB request.
  useEffect(() => {
    if (!serviceWorkerSupported()) return;
    const path = `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
    const take = () =>
      void takeComposerRequest(path).then(
        (request) => {
          if (request !== null) apply(request.text);
        },
        (error: unknown) => console.warn("Could not read the notification reply", error),
      );
    // A thread already on screen does not mount again when the worker sends the page to it.
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "t3:navigate" && event.data.path === path) take();
    };
    take();
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [environmentId, threadId]);

  return null;
}
