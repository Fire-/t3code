import { T, useGT, useMessages } from "gt-react";
import { TextQuoteIcon } from "lucide-react";
import { createContext, use, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TAP_CITE_OUTLINE_CLASS_NAME } from "./tapCiteOutline";
import { TimelineRowCtx } from "./timelineRowContext";

export const MESSAGE_HEADING_LEVEL = 3;

/** How headings name the thread owner's messages. Unset, the reader is the owner: "You". */
export const OwnerMessageAuthorContext = createContext<string | undefined>(undefined);

export function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="sr-only select-none">{children}</h3>;
}

/** Marks a message whose paragraphs and list items a tap cites while "Cite items" is on. */
export const TAP_CITE_AREA_CLASS_NAME = `${TAP_CITE_OUTLINE_CLASS_NAME} rounded-md [&_:is(p,li)]:cursor-pointer [&_:is(p,li):active]:bg-primary/10`;

/** "Cite items" on any message switches tap-to-cite for the whole thread. */
export function TapCiteToggle({ text }: { text: string }) {
  const { tapCiteOn, onToggleTapCite } = use(TimelineRowCtx);
  const gt = useGT();
  if (!onToggleTapCite || !text.trim()) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant={tapCiteOn ? "secondary" : "ghost-muted"}
          aria-pressed={tapCiteOn}
          onClick={onToggleTapCite}
          aria-label={gt`Cite items`}
        />
      }
      label={
        <>
          <T>Tap a paragraph or list item to cite it</T>
        </>
      }
    >
      <TextQuoteIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

export function TimelineRowTimestamp({
  createdAt,
  timestampFormat,
  className,
  alwaysVisible = false,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
  className?: string;
  alwaysVisible?: boolean;
}) {
  const m = useMessages();
  return (
    <SharedTooltipTrigger
      holdPositionOnExit={!alwaysVisible}
      render={
        <span
          className={cn(
            "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md text-muted-foreground text-xs tabular-nums opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
            alwaysVisible && "pointer-events-auto static opacity-100",
            className,
          )}
        />
      }
      label={formatChatTimestampTooltip(createdAt, timestampFormat, m)}
    >
      {formatDayAwareTimestamp(createdAt, timestampFormat, undefined, undefined, m)}
    </SharedTooltipTrigger>
  );
}

export function ActivityShimmerOverlay({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className={cn("live-activity-focus-aligned block text-foreground", className)}>
          {children}
        </span>
      </span>
    </span>
  );
}
