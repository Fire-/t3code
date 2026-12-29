import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { useProject, useThreadShell } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ThreadSymbolForm, type ThreadSymbolChange } from "./ThreadSymbolForm";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "./ui/dialog";
import { toastManager } from "./ui/toast";

export default function ThreadSymbolDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const thread = useThreadShell(threadRef);
  const project = useProject(
    thread ? { environmentId: thread.environmentId, projectId: thread.projectId } : null,
  );
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const uploadPicture = useAtomCommand(serverEnvironment.uploadThreadSymbolPicture, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  if (!thread) return null;

  const save = async ({ symbol, pictureData }: ThreadSymbolChange) => {
    setBusy(true);
    const failed = () => {
      setBusy(false);
      toastManager.add({ type: "error", title: m(msg("Could not save the notification icon")) });
    };
    let saved: ThreadSymbol | null = symbol;
    if (symbol && pictureData) {
      const upload = await uploadPicture({
        environmentId: threadRef.environmentId,
        input: { data: pictureData },
      });
      if (upload._tag === "Failure") return failed();
      saved = { ...symbol, picture: upload.value.picture };
    }
    const result = await updateMetadata({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, symbol: saved },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) return failed();
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="w-full sm:w-[32rem]">
        <DialogHeader>
          <DialogTitle>
            <T>Notification icon</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Shown on this thread's push notifications. Without one, they use the project's icon,
              then T3.
            </T>
          </DialogDescription>
        </DialogHeader>
        <ThreadSymbolForm
          title={thread.title}
          current={thread.symbol ?? null}
          projectIcon={project?.projectIcon ?? null}
          busy={busy}
          onSubmit={(change) => void save(change)}
          onCancel={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}
