import { useAtomValue } from "@effect/atom-react";
import type { AnyRouter } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { type ComposerThreadTarget, composerTargetKey } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { appAtomRegistry } from "../rpc/atomRegistry";

interface ShareSend {
  readonly targetKey: string;
  readonly prompt: string;
}

// In memory only: a reload never sends anything.
const shareSendAtom = Atom.make<ShareSend | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:share-send"),
);

/**
 * Carries a press of Send on the share screen to the destination's composer, which sends the draft
 * once, as its own Send button would. Editing the draft or leaving the thread first withdraws it.
 */
export function sendShareFromComposer(
  target: ComposerThreadTarget,
  prompt: string,
  router: AnyRouter,
): void {
  const send: ShareSend = { targetKey: composerTargetKey(target), prompt };
  appAtomRegistry.set(shareSendAtom, send);
  const stop = router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
    if (!pathChanged) return;
    stop();
    if (appAtomRegistry.get(shareSendAtom) === send) appAtomRegistry.set(shareSendAtom, null);
  });
}

interface ShareSendComposer {
  readonly targetKey: string;
  readonly prompt: string;
  /** "wait" while the composer cannot send yet, "refuse" when a send would mean something else. */
  readonly state: "ready" | "wait" | "refuse";
}

export function shareSendAction(
  send: ShareSend | null,
  composer: ShareSendComposer,
): "keep" | "submit" | "withdraw" {
  if (send === null || send.targetKey !== composer.targetKey) return "keep";
  if (send.prompt !== composer.prompt || composer.state === "refuse") return "withdraw";
  return composer.state === "ready" ? "submit" : "keep";
}

export function useShareSend(composer: ShareSendComposer, onSubmit: () => void): void {
  const action = shareSendAction(useAtomValue(shareSendAtom), composer);
  const submit = useStableCallback(onSubmit);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the composer that sends mounts only after the share screen is gone
  useEffect(() => {
    if (action === "keep") return;
    appAtomRegistry.set(shareSendAtom, null);
    if (action === "submit") submit();
  }, [action, submit]);
}
