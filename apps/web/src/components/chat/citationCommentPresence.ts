import { useSyncExternalStore } from "react";

let openCount = 0;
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

const getSnapshot = () => openCount > 0;
const getServerSnapshot = () => false;

/** Marks a citation comment box open until the returned release runs. */
export function holdCitationCommentOpen(): () => void {
  openCount += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openCount -= 1;
    notify();
  };
}

/** Whether any citation comment box is open, in any composer. */
export function useCitationCommentOpen(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
