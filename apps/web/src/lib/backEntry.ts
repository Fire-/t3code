import type { AppRouter } from "../router";

/** Whether back stays in this page load, where blockers run. */
function isBackWithinPage(): boolean {
  const { navigation } = window as { navigation?: Navigation };
  if (!navigation?.currentEntry) return window.history.length > 1;
  return navigation.entries()[navigation.currentEntry.index - 1]?.sameDocument === true;
}

/**
 * Back from the first entry of a page load leaves the page without a popstate, so no blocker runs.
 * A tap or key press there for which `shouldAdd` holds adds another entry for the same page. Chrome
 * may skip later entries after a navigation nobody tapped for, but the next tap restores them.
 */
export function startBackEntry(
  router: AppRouter,
  { shouldAdd, onUnhandledBack }: { shouldAdd: () => boolean; onUnhandledBack: () => void },
): () => void {
  // Chrome skips entries added without a user activation, which touch grants on pointerup.
  const events = ["pointerup", "keydown"] as const;
  let stopWatchingBack = () => {};
  const addEntry = () => {
    if (isBackWithinPage()) return;
    if (navigator.userActivation?.isActive === false || !shouldAdd()) return;
    stopWatchingBack();
    const { state } = router.history.location;
    // The same key keeps the router from treating it as another visit, like a second citation jump.
    window.history.pushState({ ...state, __TSR_index: state.__TSR_index + 1 }, "");
    stopWatchingBack = router.history.subscribe(({ location, action }) => {
      if (action.type !== "BACK" || location.state.__TSR_index !== state.__TSR_index) return;
      stopWatchingBack();
      if (location.state.__TSR_key === state.__TSR_key) onUnhandledBack();
    });
  };
  for (const event of events) window.addEventListener(event, addEntry, true);
  return () => {
    for (const event of events) window.removeEventListener(event, addEntry, true);
  };
}
