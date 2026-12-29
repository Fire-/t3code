import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense } from "react";

import { DialogWindow } from "./DialogWindow";
import { threadSymbolDialog } from "./threadSymbolDialogState";

// The Lucide sets load only when a symbol is picked.
const ThreadSymbolDialog = lazy(() => import("./ThreadSymbolDialog"));

export function ThreadSymbolDialogHost() {
  const request = useAtomValue(threadSymbolDialog.atom);
  if (request === null) return null;
  const close = () => threadSymbolDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <Suspense fallback={null}>
        <ThreadSymbolDialog threadRef={request.threadRef} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}
