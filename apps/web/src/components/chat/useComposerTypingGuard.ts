import { useEffect, useState } from "react";
import {
  createComposerTypingGuardState,
  nextComposerTypingGuardRelease,
  updateComposerTypingGuard,
} from "./composerTypingGuard";

// Outlives the composer, so leaving a thread and coming back never hides a question again.
const shownQuestionIds = new Set<string>();

export function useComposerTypingGuard(
  scope: string,
  requests: {
    readonly approvalIds: readonly string[];
    readonly questionIds: readonly string[];
    readonly writing: boolean;
  },
) {
  const requestsKey = JSON.stringify([
    requests.approvalIds,
    requests.questionIds,
    requests.writing,
  ]);
  const [snapshot, setSnapshot] = useState(() => ({
    scope,
    requestsKey,
    state: updateComposerTypingGuard(createComposerTypingGuardState(shownQuestionIds), {
      type: "sync",
      ...requests,
      now: Date.now(),
    }),
  }));
  const state = snapshot.state;
  if (snapshot.scope !== scope || snapshot.requestsKey !== requestsKey) {
    setSnapshot((current) => ({
      scope,
      requestsKey,
      state: updateComposerTypingGuard(
        current.scope === scope
          ? current.state
          : {
              ...createComposerTypingGuardState(shownQuestionIds),
              focused: current.state.focused,
            },
        { type: "sync", ...requests, now: Date.now() },
      ),
    }));
  }
  const dispatch = (event: Parameters<typeof updateComposerTypingGuard>[1]) => {
    setSnapshot((current) => ({
      ...current,
      state: updateComposerTypingGuard(current.state, event),
    }));
  };
  const onDraftChange = () => dispatch({ type: "type", now: Date.now() });
  const onFocus = () => dispatch({ type: "focus" });
  const onBlur = () => dispatch({ type: "blur", now: Date.now() });
  const onSend = () => dispatch({ type: "send" });
  const onOpen = () => dispatch({ type: "open" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the questions this commit shows, for composers mounted later
  useEffect(() => {
    for (const id of state.questionIds) if (!state.held.has(id)) shownQuestionIds.add(id);
  }, [state.questionIds, state.held]);
  const releaseAt = nextComposerTypingGuardRelease(state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a timer that releases held requests once writing has been idle long enough
  useEffect(() => {
    if (releaseAt === Infinity) return;
    const timeout = window.setTimeout(
      () => dispatch({ type: "idle", now: releaseAt }),
      Math.max(0, releaseAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [releaseAt, dispatch]);
  return { heldRequestIds: state.held, onDraftChange, onFocus, onBlur, onSend, onOpen };
}
