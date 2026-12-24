import type { AppRouter } from "../router";

function isOnlySessionEntry(): boolean {
  const { navigation } = window as { navigation?: Navigation };
  return (navigation ? navigation.entries() : window.history).length === 1;
}

/**
 * Back on the session's only history entry exits the app without a popstate, so no blocker runs.
 * The first tap or key press for which `shouldAdd` holds adds a second entry for the same page.
 * Any navigation adds one too, and the count never returns to one, so this happens at most once.
 */
export function startBackEntry(
  router: AppRouter,
  { shouldAdd, onUnhandledBack }: { shouldAdd: () => boolean; onUnhandledBack: () => void },
): () => void {
  // Chrome skips entries added without a user activation, which touch grants on pointerup.
  const events = ["pointerup", "keydown"] as const;
  const stopListening = () => {
    for (const event of events) window.removeEventListener(event, addEntry, true);
  };
  const addEntry = () => {
    if (!isOnlySessionEntry()) return stopListening();
    if (navigator.userActivation?.isActive === false || !shouldAdd()) return;
    stopListening();
    const { state } = router.history.location;
    // The same key keeps the router from treating it as another visit, like a second citation jump.
    window.history.pushState({ ...state, __TSR_index: state.__TSR_index + 1 }, "");
    const unsubscribe = router.history.subscribe(({ location, action }) => {
      if (action.type !== "BACK" || location.state.__TSR_index !== state.__TSR_index) return;
      unsubscribe();
      if (location.state.__TSR_key === state.__TSR_key) onUnhandledBack();
    });
  };
  for (const event of events) window.addEventListener(event, addEntry, true);
  return stopListening;
}
