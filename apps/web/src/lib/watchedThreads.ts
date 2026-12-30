import type { ClientActivityReportInput } from "@t3tools/contracts/background";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { isPageInView, subscribeDocumentActivity } from "./documentActivity";

// Reports otherwise go out every 75s, too stale for a two-minute limit on input.
const INPUT_REPORT_MS = 30_000;
// Not "scroll": a thread that follows its own output scrolls with nobody there.
const INPUT_EVENTS = [
  "pointerdown",
  "pointermove",
  "keydown",
  "wheel",
  "touchstart",
  "touchmove",
] as const;

interface WatchedWindow {
  /** One entry per mounted thread view. */
  readonly shown: Set<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>;
  lastInputAt: number | null;
  reportedInputAt: number;
}

// A thread pop-out is its own window, with its own focus and input.
const states = new WeakMap<Window, WatchedWindow>();
const showing = new Set<Window>();
const listeners = new Set<() => void>();

const changed = () => {
  for (const listener of listeners) listener();
};

export function subscribeWatchedThreads(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function watchWindow(view: Window): WatchedWindow {
  const existing = states.get(view);
  if (existing) return existing;
  const state: WatchedWindow = {
    shown: new Set(),
    lastInputAt: null,
    reportedInputAt: Number.NEGATIVE_INFINITY,
  };
  const onInput = () => {
    const now = performance.now();
    state.lastInputAt = now;
    if (state.shown.size === 0 || now - state.reportedInputAt <= INPUT_REPORT_MS) return;
    state.reportedInputAt = now;
    changed();
  };
  for (const type of INPUT_EVENTS) {
    view.addEventListener(type, onInput, { capture: true, passive: true });
  }
  subscribeDocumentActivity(changed, view);
  states.set(view, state);
  return state;
}

/** Says `view` shows a thread until the returned function runs. */
export function retainWatchedThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  view: Window,
): () => void {
  const state = watchWindow(view);
  const entry = { environmentId, threadId };
  state.shown.add(entry);
  showing.add(view);
  changed();
  return () => {
    state.shown.delete(entry);
    if (state.shown.size === 0) showing.delete(view);
    changed();
  };
}

/** This environment's threads on screen in the focused window, if any window is focused. */
export function watchedThreads(
  environmentId: EnvironmentId,
): ClientActivityReportInput["watching"] {
  for (const view of showing) {
    const state = states.get(view);
    if (!state || state.lastInputAt === null) continue;
    if (!isPageInView(view) || !view.document.hasFocus()) continue;
    const threadIds = [...state.shown]
      .filter((entry) => entry.environmentId === environmentId)
      .map((entry) => entry.threadId);
    if (threadIds.length === 0) continue;
    return {
      threadIds: [...new Set(threadIds)].slice(0, 16),
      inputAgeMs: Math.round(performance.now() - state.lastInputAt),
    };
  }
  return undefined;
}
