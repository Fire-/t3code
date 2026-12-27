import { create } from "zustand";

/**
 * Threads where "Cite items" is on, by scoped thread key. The timeline ends the mode when the user
 * sends or leaves the thread; the file panel reads and switches the same one.
 */
const useTapCiteStore = create<{ readonly threads: ReadonlySet<string> }>(() => ({
  threads: new Set(),
}));

export function useTapCiteMode(threadKey: string): boolean {
  return useTapCiteStore((state) => state.threads.has(threadKey));
}

export function setTapCiteMode(threadKey: string, on: boolean): void {
  const { threads } = useTapCiteStore.getState();
  if (threads.has(threadKey) === on) return;
  const next = new Set(threads);
  if (on) next.add(threadKey);
  else next.delete(threadKey);
  useTapCiteStore.setState({ threads: next });
}
