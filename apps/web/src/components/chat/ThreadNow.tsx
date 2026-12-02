import { CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { threadSyncLabel, type ThreadSyncPhase } from "../../threadSync";
import { cn } from "~/lib/utils";
import { useGT, useMessages } from "gt-react";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerBanner } from "./ComposerBanner";

/** A line of thread state for the end of the timeline. */
export interface ThreadNowItem {
  readonly id: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  /** Opens from the title and detail, for state that does not fit on one line. */
  readonly details?: ReactNode;
  readonly actions?: ReactNode;
}

/** Matches ThreadStatusLine, so every line at the end of the timeline reads as one family. */
const lineClassName = cn(
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
  // Inline actions keep their text size but get a finger-sized hit area on touch.
  "pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5",
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
);

/** One line of thread state at the end of the timeline: icon, title, detail, then actions. */
function ThreadNowLine({
  item,
  announce = false,
}: {
  readonly item: ThreadNowItem;
  /** Announces the line when it appears; only for something that needs the user. */
  readonly announce?: boolean;
}) {
  const gt = useGT();
  const text = (
    <>
      {item.title}
      {item.description ? (
        <>
          {" "}
          <span className="ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80">
            {item.description}
          </span>
        </>
      ) : null}
    </>
  );
  return (
    <div
      role={announce ? "alert" : undefined}
      className={cn(lineClassName, "items-baseline")}
      data-thread-now-line="true"
    >
      <span aria-hidden className="flex size-3.5 shrink-0 self-center items-center justify-center">
        {item.icon}
      </span>
      {item.details ? (
        <Popover>
          <PopoverTrigger
            openOnHover
            render={
              <button
                type="button"
                className="min-w-0 cursor-pointer truncate text-start hover:text-foreground"
              />
            }
          >
            {text}
          </PopoverTrigger>
          <PopoverPopup
            aria-label={typeof item.title === "string" ? item.title : gt`Details`}
            tooltipStyle
            side="top"
            className="max-w-[min(30rem,calc(100vw-2rem))] whitespace-normal wrap-anywhere"
          >
            <ComposerBanner.Scroll className="max-h-[min(var(--available-height),24rem,40dvh)]">
              {item.details}
            </ComposerBanner.Scroll>
          </PopoverPopup>
        </Popover>
      ) : (
        <span className="min-w-0 truncate">{text}</span>
      )}
      {item.actions ? (
        <span className="ms-1.5 flex shrink-0 items-baseline gap-2.5">{item.actions}</span>
      ) : null}
    </div>
  );
}

/**
 * The sync status, last at the end of the timeline. It comes and goes within a second or two, so
 * it takes no height: it sits in the gap above the composer instead of moving the whole chat by a
 * line each time it shows and hides.
 */
export function ThreadSyncStatus({ phase }: { readonly phase: ThreadSyncPhase }) {
  const m = useMessages();
  return (
    <div className="relative h-0">
      <div
        className={cn(lineClassName, "absolute inset-x-0 top-0 pb-0")}
        role={phase === "failed" ? "alert" : "status"}
        data-composer-sync-status={phase}
      >
        {phase === "failed" ? <CircleAlertIcon aria-hidden /> : <RefreshCwIcon aria-hidden />}
        <span className="truncate">{threadSyncLabel(phase, m)}</span>
      </div>
    </div>
  );
}

/**
 * What the thread is doing now, at the end of the timeline: what needs you, background work,
 * then the agent's tasks and goal.
 */
export function ThreadNow({
  attention,
  work,
  tasks,
  goal,
}: {
  /** Something that needs you elsewhere, such as a subagent's question. */
  readonly attention: ThreadNowItem | null;
  readonly work: ThreadNowItem | null;
  readonly tasks: ThreadNowItem | null;
  readonly goal: ThreadNowItem | null;
}): ReactNode {
  return (
    <>
      {attention ? <ThreadNowLine item={attention} announce /> : null}
      {work ? <ThreadNowLine item={work} /> : null}
      {tasks ? <ThreadNowLine item={tasks} /> : null}
      {goal ? <ThreadNowLine item={goal} /> : null}
    </>
  );
}
