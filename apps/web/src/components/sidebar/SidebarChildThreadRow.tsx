import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { memo, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  resolveSidebarRowAccessibility,
  resolveThreadLastVisitedAt,
  resolveWorkingStartedAt,
} from "../Sidebar.logic";
import {
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  TopStatusIcon,
  WorkingDuration,
  type SidebarProviderEntry,
} from "./SidebarThreadRow";

const childRowInsetClassName = (inFolder: boolean) => (inFolder ? "ps-12" : "ps-7");

/**
 * One line under a parent's row: a running subagent, side chat or delegated task, or a thread the
 * parent supervises.
 */
export const SidebarChildThreadRow = memo(function SidebarChildThreadRow(props: {
  thread: SidebarThreadSummary;
  parentRowKey: string;
  inFolder: boolean;
  isActive: boolean;
  hidden: boolean;
  providerEntry: SidebarProviderEntry | null;
  onActivate: (threadRef: ScopedThreadRef) => void;
  /** Set for a supervised thread, which is managed like any other in the list. */
  onContextMenu?:
    | ((
        threadRef: ScopedThreadRef,
        position: { x: number; y: number },
        source: ContextMenuSource,
      ) => void)
    | undefined;
}) {
  const { thread, onActivate, onContextMenu } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const { topStatus } = resolveSidebarThreadStatus(
    thread,
    resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
    null,
    gt,
  );
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: topStatus?.label ?? null,
    projectDisplayName: null,
    isActive: props.isActive,
  });
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onActivate(threadRef);
  };
  return (
    <li className={cn("list-none", props.hidden && "invisible")}>
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={threadKey}
        data-sidebar-parent={props.parentRowKey}
        data-testid="sidebar-child-row"
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        className={cn(
          "group/sidebar-row flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pe-2.5 text-left text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          childRowInsetClassName(props.inFolder),
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
        onClick={() => onActivate(threadRef)}
        onKeyDown={handleKeyDown}
        onContextMenu={
          onContextMenu === undefined
            ? undefined
            : (event) => {
                event.preventDefault();
                onContextMenu(
                  threadRef,
                  { x: event.clientX, y: event.clientY },
                  contextMenuSourceOf(event),
                );
              }
        }
      >
        {props.providerEntry ? (
          <span className="inline-flex shrink-0 items-center" aria-hidden>
            <ProviderInstanceIcon
              driverKind={props.providerEntry.driverKind}
              displayName={props.providerEntry.displayName}
              accentColor={props.providerEntry.accentColor}
              acpRegistryAgentId={props.providerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={props.providerEntry.acpRegistryIconUrl}
              size="compact"
              iconClassName="size-3 opacity-60"
            />
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
          {thread.title}
        </span>
        <span
          aria-hidden
          className={cn(
            "ml-auto inline-flex shrink-0 items-center gap-1 tabular-nums",
            topStatus?.className,
          )}
        >
          {topStatus === null ? (
            <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
          ) : (
            <>
              <TopStatusIcon icon={topStatus.icon} className="size-3" />
              {threadRuntimeIsActive(thread.runtime) ? (
                <WorkingDuration
                  environmentId={thread.environmentId}
                  startedAt={resolveWorkingStartedAt(thread)}
                />
              ) : (
                topStatus.label
              )}
            </>
          )}
        </span>
      </div>
    </li>
  );
});

/** Counts the running children past the ones listed; it opens nothing. */
export function SidebarChildThreadOverflow(props: {
  count: number;
  inFolder: boolean;
  hidden: boolean;
}) {
  const gt = useGT();
  return (
    <li
      data-testid="sidebar-child-overflow"
      className={cn(
        "flex h-6 list-none items-center pe-2.5 text-xs text-sidebar-muted-foreground",
        childRowInsetClassName(props.inFolder),
        props.hidden && "invisible",
      )}
    >
      {gt`${plural(
        { count: props.count },
        {
          one: part`+${{ count: props.count }} more running`,
          other: part`+${{ count: props.count }} more running`,
        },
      )}`}
    </li>
  );
}

/** Lists or folds away the children past the ones a parent's row shows. */
export function SidebarChildThreadToggle(props: {
  parentRowKey: string;
  /** How many more it lists, or null once they are listed. */
  moreCount: number | null;
  inFolder: boolean;
  hidden: boolean;
  onToggle: (parentRowKey: string) => void;
}) {
  const gt = useGT();
  const { moreCount, parentRowKey } = props;
  return (
    <li className={cn("list-none", props.hidden && "invisible")}>
      <button
        type="button"
        aria-expanded={moreCount === null}
        data-sidebar-row={`${parentRowKey}:children`}
        data-sidebar-parent={parentRowKey}
        data-testid="sidebar-child-toggle"
        onClick={() => props.onToggle(parentRowKey)}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pe-2.5 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          childRowInsetClassName(props.inFolder),
        )}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0", moreCount === null && "rotate-180")}
        />
        {moreCount === null
          ? gt`Show less`
          : gt`${plural(
              { count: moreCount },
              {
                one: part`Show ${{ count: moreCount }} more`,
                other: part`Show ${{ count: moreCount }} more`,
              },
            )}`}
      </button>
    </li>
  );
}
