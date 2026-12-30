export const COMPOSER_TYPING_IDLE_MS = 1500;

/** `seen` holds requests already shown, which are never held again. */
export function createComposerTypingGuardState(seen: Iterable<string> = []) {
  return {
    seen: new Set(seen),
    held: new Set<string>(),
    questionIds: [] as readonly string[],
    focused: false,
    lastTypedAt: -Infinity,
    writing: false,
    stoppedWritingAt: -Infinity,
  };
}

type TypingGuardState = ReturnType<typeof createComposerTypingGuardState>;

type TypingGuardEvent =
  | {
      type: "sync";
      approvalIds: readonly string[];
      questionIds: readonly string[];
      /** The thread draft has content, or voice input is running for it. Only questions wait for it. */
      writing: boolean;
      now: number;
    }
  | { type: "type" | "blur" | "idle"; now: number }
  | { type: "focus" | "send" | "open" };

function releaseTime(state: TypingGuardState, requestId: string): number {
  const typingEndsAt = state.lastTypedAt + COMPOSER_TYPING_IDLE_MS;
  if (!state.questionIds.includes(requestId)) return typingEndsAt;
  return state.writing
    ? Infinity
    : Math.max(typingEndsAt, state.stoppedWritingAt + COMPOSER_TYPING_IDLE_MS);
}

/** When the next held request is due to show, or `Infinity` while none is due. */
export function nextComposerTypingGuardRelease(state: TypingGuardState): number {
  return Math.min(Infinity, ...[...state.held].map((id) => releaseTime(state, id)));
}

/** Keeps the set's identity when nothing was released, so its readers do not re-render. */
function keepHeld(state: TypingGuardState, keep: (requestId: string) => boolean): TypingGuardState {
  const held = new Set([...state.held].filter(keep));
  return held.size === state.held.size ? state : { ...state, held };
}

export function updateComposerTypingGuard(
  state: TypingGuardState,
  event: TypingGuardEvent,
): TypingGuardState {
  switch (event.type) {
    case "sync": {
      const { approvalIds, questionIds, writing, now } = event;
      const typing = state.focused && now - state.lastTypedAt < COMPOSER_TYPING_IDLE_MS;
      const requestIds = [...approvalIds, ...questionIds];
      const next = keepHeld(state, (id) => requestIds.includes(id));
      const added = requestIds.filter(
        (id) => !state.seen.has(id) && (typing || (writing && questionIds.includes(id))),
      );
      return {
        ...next,
        seen: new Set([...state.seen, ...requestIds]),
        held: added.length === 0 ? next.held : new Set([...next.held, ...added]),
        questionIds,
        writing,
        stoppedWritingAt: state.writing && !writing ? now : state.stoppedWritingAt,
      };
    }
    case "type":
      return { ...state, lastTypedAt: event.now };
    case "focus":
      return { ...state, focused: true };
    case "blur":
    case "idle": {
      const next =
        event.type === "blur" ? { ...state, focused: false, lastTypedAt: -Infinity } : state;
      return keepHeld(next, (id) => releaseTime(next, id) > event.now);
    }
    case "send":
      return keepHeld({ ...state, lastTypedAt: -Infinity }, () => false);
    case "open":
      return keepHeld(state, (id) => !state.questionIds.includes(id));
  }
}
