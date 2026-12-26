import { canFollowThread } from "@t3tools/client-runtime/state/thread-follows";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { BellIcon, BellRingIcon } from "lucide-react";

import { useQuietThreadShell } from "../../state/entities";
import { setThreadFollowed, useThreadFollowed } from "../../threadFollows";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Follows the open thread for this client's notifications. A phone keeps the room for the title. */
export function ThreadFollowButton({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const followed = useThreadFollowed(threadRef);
  const thread = useQuietThreadShell(threadRef);
  if (thread === null || !canFollowThread(thread)) return null;
  return (
    <span className="hidden shrink-0 sm:flex pointer-coarse:mr-3">
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Follow on this device`}
            aria-pressed={followed}
            onClick={() => void setThreadFollowed(threadRef, !followed)}
          />
        }
        label={followed ? gt`Following on this device` : gt`Follow on this device`}
      >
        {followed ? <BellRingIcon className="text-foreground" /> : <BellIcon />}
      </SharedTooltipTrigger>
    </span>
  );
}
