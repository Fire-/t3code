import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  sideThreadOpenIntentOf,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import {
  compactBackgroundWorkLabels,
  presentPendingBackgroundWork,
  presentProviderGoal,
  providerGoalControls,
  type RunStopPresentation,
  type ThreadTodoListPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { TaskCitation } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import { mSource, msg, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CircleStopIcon,
  GitBranchIcon,
  ListTodoIcon,
  MessageCircleIcon,
  ShieldQuestionIcon,
  TargetIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment, useState } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { tickLiveDuration } from "~/lib/tickTextContent";
import { cn, isMacPlatform } from "~/lib/utils";
import { BackgroundWorkDetailsPanel, BackgroundWorkDetailsTrigger } from "./BackgroundWorkDetails";
import { UserExclamationIcon } from "../UserExclamationIcon";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ThreadNowItem } from "./ThreadNow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function extensionStatusBannerItem(
  statuses: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>,
): ComposerBannerStackItem | null {
  if (statuses.length === 0) return null;
  return {
    id: "pi-extension-status",
    variant: "default",
    icon: <span>▸</span>,
    title: <output>{`Pi · ${statuses.map((status) => status.text).join(" · ")}`}</output>,
  };
}

/** Subagents and side chats waiting on the user, unless the parent is itself waiting on them. */
export function childInputNowItem(
  input: {
    readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
    readonly parentAwaitingUser: boolean;
    // A task delegated to a linked environment lives there, not where the parent runs.
    readonly onOpenThread: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
      intent?: SideThreadOpenIntent,
    ) => void;
  },
  resolve: MessageResolver = mSource,
): (ThreadNowItem & { readonly waitingLabel: string }) | null {
  const { childThreadInputs, onOpenThread } = input;
  const first = childThreadInputs[0];
  if (!first || input.parentAwaitingUser) return null;
  return {
    id: `child-input:${first.id}`,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: first.hasPendingApprovals ? (
      <ShieldQuestionIcon className="text-info-foreground" />
    ) : (
      <MessageCircleIcon className="text-info-foreground" />
    ),
    title: childThreadInputsTitle(childThreadInputs, resolve),
    waitingLabel: childThreadInputs.every((child) => child.lineage.sideChat === true)
      ? resolve(msg("Side chat waiting"))
      : resolve(msg("Subagent waiting")),
    description: childThreadInputs.map((child, index) => (
      <Fragment key={child.id}>
        {index > 0 ? " " : null}
        <span className="whitespace-nowrap">
          <InlineButton
            tone="muted"
            onClick={(event) =>
              onOpenThread(
                child.id,
                child.environmentId,
                sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
              )
            }
          >
            {child.title}
          </InlineButton>
          {index < childThreadInputs.length - 1 ? "," : null}
        </span>
      </Fragment>
    )),
    actions: (
      <InlineButton
        onClick={(event) =>
          onOpenThread(
            first.id,
            first.environmentId,
            sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
          )
        }
      >
        {first.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
      </InlineButton>
    ),
  };
}

/** The thread's goal, for the end of the timeline. */
export function goalNowItem(
  input: {
    readonly threadId: ThreadId;
    readonly goal: OrchestrationV2ProviderGoal;
    /** The driver of the thread's provider; it decides which controls the server accepts. */
    readonly driver: ProviderDriverKind | null;
    readonly isWorking: boolean;
    readonly onSendCommand: (text: string, failureMessage: string) => Promise<void>;
    readonly locale: string | undefined;
  },
  resolve: MessageResolver = mSource,
): ThreadNowItem {
  const { isWorking, onSendCommand } = input;
  const presentation = presentProviderGoal(input.goal, isWorking, resolve, input.locale);
  const controls = providerGoalControls({
    goal: input.goal,
    driver: input.driver,
    busy: isWorking,
  });
  return {
    id: `goal:${input.threadId}`,
    icon: <TargetIcon />,
    title: (
      <Popover>
        <PopoverTrigger openOnHover render={<InlineButton />}>
          {presentation.title}
          {presentation.usage === null ? null : ` · ${presentation.usage}`}
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          width="md"
          padding="compact"
          aria-label={resolve(msg("Goal objective"))}
        >
          <p className="whitespace-pre-wrap wrap-anywhere text-sm">{presentation.objective}</p>
        </PopoverPopup>
      </Popover>
    ),
    description: presentation.objective,
    actions: controls.canClear ? (
      <>
        {controls.canResume ? (
          <>
            <InlineButton
              onClick={() =>
                void onSendCommand("/goal resume", resolve(msg("Failed to resume goal.")))
              }
            >
              <T context="verb, resumes the goal">Resume</T>
            </InlineButton>
            <span aria-hidden>·</span>
          </>
        ) : null}
        <InlineButton
          tone="muted"
          onClick={() => void onSendCommand("/goal clear", resolve(msg("Failed to clear goal.")))}
        >
          <T context="verb, clears the goal">Clear</T>
        </InlineButton>
      </>
    ) : undefined,
  };
}

/** A Stop the provider has not finished; Force stop once it stops answering. */
export function runStopNowItem(input: {
  readonly resolve: MessageResolver;
  readonly locale: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly stop: RunStopPresentation;
  readonly canForceStop: boolean;
  readonly forceStopping: boolean;
  readonly onForceStop: () => void;
}): ThreadNowItem {
  const unresponsive = input.stop.state === "unresponsive";
  const requestedAtMs = Date.parse(input.stop.requestedAt);
  return {
    id: `run-stop:${input.threadId}`,
    icon: unresponsive ? (
      <TriangleAlertIcon className="text-warning-foreground" />
    ) : (
      <CircleStopIcon />
    ),
    title: unresponsive ? (
      <T>Agent not responding to Stop</T>
    ) : (
      <T context="run status">Stopping</T>
    ),
    description: unresponsive ? (
      <T>It may be short on memory. Force stop kills its processes.</T>
    ) : undefined,
    actions: (
      <>
        <span
          ref={tickLiveDuration(input.environmentId, requestedAtMs, input.resolve, input.locale)}
          className="tabular-nums"
        />
        {unresponsive && input.canForceStop ? (
          <InlineButton disabled={input.forceStopping} onClick={input.onForceStop}>
            {input.forceStopping ? <T>Force stopping...</T> : <T>Force stop</T>}
          </InlineButton>
        ) : null}
      </>
    ),
  };
}

/** Steps whose text asks fire for something, per the shared to-do convention. */
const WAITING_ON_FIRE = /^Waiting on fire\b/;

/**
 * The Tasks popover's rows. Tapping a row cites the item into the composer and closes the
 * popover; the `Waiting (N)` pill jumps straight to the steps waiting on fire.
 */
function TaskCiteListDetails(input: {
  readonly steps: ThreadTodoListPresentation["steps"];
  readonly onCiteStep?: ((taskCitation: TaskCitation) => void) | undefined;
}) {
  const gt = useGT();
  const [waitingOnly, setWaitingOnly] = useState(false);
  const waitingSteps = input.steps.filter((step) => WAITING_ON_FIRE.test(step.text));
  const shownSteps = waitingOnly ? waitingSteps : input.steps;
  const row = (step: ThreadTodoListPresentation["steps"][number], position: number) => {
    const content = (
      <>
        <span
          aria-hidden
          className={cn(
            "flex h-4 shrink-0 items-center [&_svg]:size-3",
            step.status === "completed" && "text-success",
          )}
        >
          {step.status === "completed" ? (
            <CheckIcon />
          ) : step.status === "running" ? (
            <CircleDotIcon />
          ) : (
            <CircleIcon />
          )}
        </span>
        <span className={cn("min-w-0", step.status === "completed" && "text-muted-foreground")}>
          <span className="sr-only">{TASK_STEP_STATUS_LABELS[step.status]}: </span>
          {step.text}
        </span>
      </>
    );
    if (!input.onCiteStep) {
      return (
        <li key={step.id} className="flex items-start gap-1.5">
          {content}
        </li>
      );
    }
    return (
      <li key={step.id}>
        <PopoverClose
          render={
            <button
              type="button"
              className="-mx-2 flex min-h-9 w-[calc(100%+--spacing(4))] items-start gap-1.5 rounded-md px-2 py-1.5 text-start active:bg-foreground/8"
            />
          }
          onClick={() =>
            input.onCiteStep?.({
              version: 1,
              stepId: step.id,
              index: position + 1,
              total: input.steps.length,
              text: step.text,
              status: step.status,
            })
          }
        >
          {content}
        </PopoverClose>
      </li>
    );
  };
  return (
    <div className="flex flex-col gap-2">
      {waitingSteps.length > 0 ? (
        <button
          type="button"
          aria-pressed={waitingOnly}
          onClick={() => setWaitingOnly((value) => !value)}
          className={cn(
            "me-auto flex min-h-6 items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs font-medium",
            waitingOnly ? "bg-foreground text-background" : "hover:bg-foreground/5",
          )}
        >
          {gt`Waiting (${{ count: waitingSteps.length }})`}
        </button>
      ) : null}
      <ol className="flex flex-col gap-1">
        {shownSteps.map((step) => row(step, input.steps.indexOf(step)))}
      </ol>
    </div>
  );
}

/** The agent's todo list progress, for the end of the timeline. */
export function tasksNowItem(input: {
  readonly threadId: ThreadId;
  readonly todoList: ThreadTodoListPresentation;
  /** Cites the tapped step into the composer; without it the rows stay plain text. */
  readonly onCiteStep?: ((taskCitation: TaskCitation) => void) | undefined;
}): ThreadNowItem {
  return {
    id: `tasks:${input.threadId}`,
    icon: <ListTodoIcon />,
    title: input.todoList.title,
    description: input.todoList.current ?? undefined,
    popover: <TaskCiteListDetails steps={input.todoList.steps} onCiteStep={input.onCiteStep} />,
  };
}

const TASK_STEP_STATUS_LABELS = {
  completed: "Done",
  running: "In progress",
  pending: "Not started",
} as const;

/**
 * Background commands and subagents, for the end of the timeline. Work only the user can finish
 * gets its own line, so it never hides among dev servers and watchers.
 */
export function backgroundWorkNowItems(
  input: BackgroundWorkNowInput,
  resolve: MessageResolver = mSource,
): { readonly userAction: ThreadNowItem | null; readonly background: ThreadNowItem | null } {
  const forUser = input.tasks.filter((task) => task.needsUserAction === true);
  const background = input.tasks.filter((task) => task.needsUserAction !== true);
  return {
    // One Stop interrupts the whole run, so it goes on one line only.
    userAction: backgroundWorkNowItem(
      { ...input, tasks: forUser, showStop: background.length === 0 },
      true,
      resolve,
    ),
    background: backgroundWorkNowItem(
      { ...input, tasks: background, showStop: true },
      false,
      resolve,
    ),
  };
}

interface BackgroundWorkNowInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly locale: string | undefined;
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

function backgroundWorkNowItem(
  input: BackgroundWorkNowInput & { readonly showStop: boolean },
  forUser: boolean,
  resolve: MessageResolver,
): ThreadNowItem | null {
  const { onOpenThread } = input;
  const presentation = presentPendingBackgroundWork(input.tasks, resolve);
  if (presentation === null) return null;
  const rows = presentation.items.map((task) => {
    const pending = input.tasks.find((candidate) => candidate.taskId === task.taskId);
    const itemKey = pending?.nativeItemId ?? task.taskId;
    // Same key derivePendingBackgroundWork gives turn-item tasks; subagent items carry progress.
    const item = input.turnItems.findLast(
      (candidate) => (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey,
    );
    const subagent = item?.type === "subagent" ? item : undefined;
    return {
      task,
      taskId: task.taskId,
      kind: task.kind,
      label:
        item?.type === "command_execution" && commandDisplayText(item.input) === task.label ? (
          <span className="font-mono in-data-[slot=popover-popup]:whitespace-pre-wrap">
            {task.label}
          </span>
        ) : task.label.includes("\n") ? (
          <span className="in-data-[slot=popover-popup]:whitespace-pre-wrap">{task.label}</span>
        ) : (
          task.label
        ),
      activity: subagent?.progress?.replace(/\s+/gu, " ").trim() || null,
      startedAtMs: item?.startedAt
        ? DateTime.toEpochMillis(item.startedAt)
        : pending?.startedAt
          ? Date.parse(pending.startedAt)
          : null,
      updatedAtMs: subagent ? DateTime.toEpochMillis(subagent.updatedAt) : 0,
    };
  });
  const [only] = rows.length === 1 ? rows : [];
  const newest = rows
    .filter((row) => row.activity)
    .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  const isCommand = (row: (typeof rows)[number]) => row.task.kind !== "subagent";
  const startedAtMs = only?.startedAtMs ?? null;
  return {
    id: `${forUser ? "user-action" : "background-work"}:${input.threadId}`,
    icon: forUser ? (
      <UserExclamationIcon className="text-info-foreground" />
    ) : rows.every(isCommand) ? (
      <TerminalIcon />
    ) : (
      <CircleDashedIcon />
    ),
    title: forUser ? (
      <T>Waiting on you</T>
    ) : only && typeof only.label !== "string" && only.task.label !== only.task.kind ? (
      <>
        {presentation.waiting ? (
          <T>
            Waiting · <Var>{only.label}</Var>
          </T>
        ) : (
          <T>
            Running · <Var>{only.label}</Var>
          </T>
        )}
      </>
    ) : (
      presentation.title
    ),
    description: forUser ? (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ) : only ? (
      only.activity
    ) : newest ? (
      <>
        {newest.label}: {newest.activity}
      </>
    ) : (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ),
    actions: (
      <>
        {startedAtMs === null ? null : (
          <span
            ref={tickLiveDuration(input.environmentId, startedAtMs, resolve, input.locale)}
            className="tabular-nums"
          />
        )}
        <BackgroundWorkDetailsTrigger
          environmentId={input.environmentId}
          threadId={input.threadId}
          tasks={input.tasks}
          turnItems={input.turnItems}
          lineLabel={forUser ? undefined : only?.task.label}
        />
        {input.showStop ? (
          <InlineButton disabled={input.stopDisabled} onClick={() => void input.onStop()}>
            {input.stopping ? (
              <T>Stopping...</T>
            ) : (
              <T context="verb, stops background work">Stop</T>
            )}
          </InlineButton>
        ) : null}
      </>
    ),
    details: (
      <BackgroundWorkDetailsPanel
        environmentId={input.environmentId}
        threadId={input.threadId}
        tasks={input.tasks}
        turnItems={input.turnItems}
        onOpenThread={onOpenThread}
        lineLabel={forUser ? undefined : only?.task.label}
      />
    ),
  };
}

/** The local checkout moved off the branch this thread last ran on. */
export function branchMismatchBannerItem(
  input: {
    readonly mismatchKey: string;
    readonly mismatch: { readonly threadBranch: string; readonly currentBranch: string };
    readonly restoreDisabled: boolean;
    readonly restoring: boolean;
    readonly onRestore: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { mismatch } = input;
  const branchTooltip = (
    <SharedTooltipTrigger
      render={
        <code className="min-w-0 truncate font-medium text-foreground">
          {mismatch.threadBranch}
        </code>
      }
      label={
        <>
          <T>
            This thread last ran on <Var>{mismatch.threadBranch}</Var>. Sending will continue on{" "}
            <Var>{mismatch.currentBranch}</Var>.
          </T>
        </>
      }
    />
  );
  return {
    id: `branch-mismatch:${input.mismatchKey}`,
    variant: "info",
    icon: <GitBranchIcon />,
    title: (
      <span className="flex min-w-0 items-baseline gap-1.5">
        <T>
          <span className="shrink-0 font-normal text-muted-foreground">Branch changed from</span>
          <Var>{branchTooltip}</Var>
        </T>
      </span>
    ),
    actions: (
      <Button size="xs" variant="ghost" disabled={input.restoreDisabled} onClick={input.onRestore}>
        {input.restoring ? <T>Restoring...</T> : <T>Restore branch</T>}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss branch change notice")),
    onDismiss: input.onDismiss,
  };
}
