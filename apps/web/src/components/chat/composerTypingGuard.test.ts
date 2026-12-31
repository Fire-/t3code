import { describe, expect, it } from "vite-plus/test";
import {
  COMPOSER_TYPING_IDLE_MS,
  createComposerTypingGuardState,
  nextComposerTypingGuardRelease,
  updateComposerTypingGuard,
} from "./composerTypingGuard";

type State = ReturnType<typeof createComposerTypingGuardState>;
type Event = Parameters<typeof updateComposerTypingGuard>[1];

const run = (state: State, ...events: Event[]) => events.reduce(updateComposerTypingGuard, state);
const sync = (
  now: number,
  requests: { approvals?: string[]; questions?: string[]; writing?: boolean },
): Event => ({
  type: "sync",
  approvalIds: requests.approvals ?? [],
  questionIds: requests.questions ?? [],
  writing: requests.writing ?? false,
  now,
});
const held = (state: State) => [...state.held];

const typing = () =>
  run(createComposerTypingGuardState(), { type: "focus" }, { type: "type", now: 1000 });
/** A question that arrived long after the last keystroke, while a draft or dictation was open. */
const writing = () =>
  run(
    typing(),
    sync(1000, { writing: true }),
    sync(60_000, { questions: ["question"], writing: true }),
  );

describe("composer typing guard", () => {
  it.each(["approvals", "questions"] as const)(
    "holds %s that arrive mid-typing, releases them on idle and never re-holds them",
    (kind) => {
      let state = run(typing(), sync(1200, { [kind]: ["request"] }));
      expect(held(state)).toEqual(["request"]);
      expect(nextComposerTypingGuardRelease(state)).toBe(1000 + COMPOSER_TYPING_IDLE_MS);
      state = run(state, { type: "idle", now: nextComposerTypingGuardRelease(state) });
      expect(held(state)).toEqual([]);
      const released = state.held;
      state = run(
        state,
        { type: "idle", now: 2600 },
        { type: "type", now: 3000 },
        sync(3100, { writing: true }),
      );
      expect(state.held).toBe(released);
      state = run(state, sync(3200, { [kind]: ["request", "new-request"], writing: true }));
      expect(held(state)).toEqual(["new-request"]);
    },
  );

  it("keeps a question waiting through pauses and blur while the draft or voice input is open", () => {
    const state = writing();
    expect(held(state)).toEqual(["question"]);
    expect(nextComposerTypingGuardRelease(state)).toBe(Infinity);
    expect(held(run(state, { type: "blur", now: 90_000 }, { type: "idle", now: 120_000 }))).toEqual(
      ["question"],
    );
  });

  it.each(["send", "open"] as const)("shows a waiting question on %s for good", (type) => {
    const state = run(writing(), { type });
    expect(held(state)).toEqual([]);
    expect(
      held(run(state, sync(61_000, {}), sync(62_000, { questions: ["question"], writing: true }))),
    ).toEqual([]);
  });

  it("shows a waiting question once writing has stopped for the idle time", () => {
    const stopped = run(writing(), sync(70_000, { questions: ["question"] }), {
      type: "blur",
      now: 70_100,
    });
    expect(held(stopped)).toEqual(["question"]);
    const releaseAt = nextComposerTypingGuardRelease(stopped);
    expect(releaseAt).toBe(70_000 + COMPOSER_TYPING_IDLE_MS);
    expect(held(run(stopped, { type: "idle", now: releaseAt }))).toEqual([]);
    // Dictation that ends in a transcript, or more typing, keeps it waiting.
    const resumed = run(stopped, sync(70_200, { questions: ["question"], writing: true }));
    expect(held(run(resumed, { type: "idle", now: releaseAt }))).toEqual(["question"]);
  });

  it("holds approvals only for recent typing, whatever the draft holds", () => {
    const paused = run(typing(), sync(60_000, { approvals: ["approval"], writing: true }));
    expect(held(paused)).toEqual([]);
    const recent = run(
      typing(),
      sync(1200, { approvals: ["approval"], questions: ["question"], writing: true }),
    );
    expect(held(run(recent, { type: "open" }))).toEqual(["approval"]);
    expect(held(run(recent, { type: "blur", now: 1300 }))).toEqual(["question"]);
    expect(held(run(recent, { type: "idle", now: 2500 }))).toEqual(["question"]);
  });
});
