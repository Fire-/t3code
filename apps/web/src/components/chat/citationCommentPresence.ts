import { useSyncExternalStore } from "react";

/** One entry per open comment box: how it makes way for a cite its own press handling cannot see. */
const openBoxes = new Set<{ readonly settle: () => void }>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => openBoxes.size > 0;
const getServerSnapshot = () => false;

/** Marks a citation comment box open until the returned release runs. */
export function holdCitationCommentOpen(settle: () => void): () => void {
  const box = { settle };
  openBoxes.add(box);
  notify();
  return () => {
    if (openBoxes.delete(box)) notify();
  };
}

/**
 * Readies open comment boxes for a cite tapped inside a sandboxed page, whose presses never reach
 * the app: a typed comment is saved, and an empty new cite gives its place to the next one.
 */
export function settleCitationComments(): void {
  for (const box of openBoxes) box.settle();
}

/** Whether any citation comment box is open, in any composer. */
export function useCitationCommentOpen(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
