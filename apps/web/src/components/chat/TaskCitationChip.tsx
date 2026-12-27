import {
  matchTaskCitationStep,
  serializeTaskCitation,
  taskCitationLabel,
  type TaskCitation,
  type TaskCiteLiveStep,
} from "@t3tools/shared/assistantCitations";
import { useGT } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  PencilIcon,
} from "lucide-react";
import { createContext, useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useStableCallback } from "~/hooks/useStableCallback";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipAction, ContextChipLabel } from "../ContextChip";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
} from "./AssistantCitationCommentEditor";
import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";
import { holdCitationCommentOpen } from "./citationCommentPresence";
import { composerFloatingLayerProps } from "./composerEventScope";

/** The Tasks popover's step icon, reused on the chip and the quote card. */
function TaskStatusGlyph({ status }: { status: TaskCitation["status"] }) {
  return status === "completed" ? (
    <CircleCheckIcon aria-hidden="true" />
  ) : status === "running" ? (
    <CircleDotIcon aria-hidden="true" />
  ) : (
    <CircleDashedIcon aria-hidden="true" />
  );
}

/** How the live list drifted from the cited snapshot while the chip waits in the draft. */
export type TaskCitationStaleness =
  | { readonly kind: "changed"; readonly liveStatus: TaskCitation["status"] }
  | { readonly kind: "gone" };

const omitComment = (citation: TaskCitation): TaskCitation => {
  const { comment: _comment, ...quoted } = citation;
  return quoted;
};

export type TaskCiteStepStatus = TaskCiteLiveStep;

/** The live list's steps at the composer; null, as in a queued message preview, hides staleness. */
export const TaskCiteStepsContext = createContext<ReadonlyArray<TaskCiteStepStatus> | null>(null);

export function taskCitationStaleness(
  citation: TaskCitation,
  steps: ReadonlyArray<TaskCiteStepStatus> | null,
): TaskCitationStaleness | undefined {
  if (!steps) return undefined;
  const step = matchTaskCitationStep(citation, steps);
  if (!step) return { kind: "gone" };
  return step.status === citation.status ? undefined : { kind: "changed", liveStatus: step.status };
}

/**
 * The composer chip for a cited to-do item. Because the Tasks popover closes on cite, the comment
 * editor shows the item as a clamped quote above the textarea, like a file comment chip does.
 */
export function TaskCitationChip({
  taskCitation,
  staleness,
  commentEditor,
}: {
  taskCitation: TaskCitation;
  staleness?: TaskCitationStaleness | undefined;
  commentEditor?: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onCancel?: () => void;
    onSave: (comment: string) => boolean;
    onSaveAndSend?: (comment: string) => boolean;
    onDraftChange?: (comment: string) => void;
    onRestoreFocus?: () => void;
  };
}) {
  const gt = useGT();
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const draftCommentRef = useRef<string | null>(null);
  const dictationRef = useRef<AssistantCitationCommentEditorHandle>(null);
  const commentTriggerRef = useRef<HTMLButtonElement>(null);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const coarsePointer = useMediaQuery({ pointer: "coarse" });
  const commentOpen = commentEditor?.open ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the uncommitted comment draft held in a ref once the parent closes the comment editor
  useEffect(() => {
    if (!commentOpen) draftCommentRef.current = null;
  }, [commentOpen]);
  const settleDraft = (reason: string): boolean => {
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason,
      draft: draftCommentRef.current,
      savedComment: taskCitation.comment,
    });
    if (dismissal.kind === "commit") return commentEditor?.onSave(dismissal.comment) ?? true;
    return dismissal.kind !== "keep-open";
  };
  // Closing unmounts the editor, which would discard its dictation, so it stays open until that lands.
  const settleDraftOnClose = (reason: string): boolean => {
    const finishing =
      reason !== "escape-key" &&
      dictationRef.current?.finish((comment) => {
        draftCommentRef.current = comment;
        if (settleDraft(reason)) commentEditor?.onOpenChange(false);
      });
    return !finishing && settleDraft(reason);
  };
  const settleForNextCite = useStableCallback(() => {
    if (settleDraftOnClose("outside-press")) commentEditor?.onOpenChange(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the timeline a comment box is open, so it stops pinning its end through soft keyboard resizes
  useEffect(() => {
    if (commentOpen) return holdCitationCommentOpen(settleForNextCite);
  }, [commentOpen, settleForNextCite]);
  const label = taskCitationLabel(taskCitation);
  const staleLabel =
    staleness?.kind === "gone"
      ? gt`Task is no longer in the current list`
      : staleness?.kind === "changed"
        ? gt`Task changed since it was cited`
        : null;
  const composerLabel = (
    <span className="inline-flex min-w-0 items-center gap-[0.2em] self-baseline">
      <TaskStatusGlyph status={taskCitation.status} />
      <ContextChipLabel className="max-w-[16em]" dir={textDirection(label)}>
        {gt`Task: ${{ label }}`}
      </ContextChipLabel>
      {staleness ? (
        <span aria-hidden className="shrink-0 opacity-70 [&_svg]:size-[0.85em]">
          {staleness.kind === "gone" ? (
            <CircleAlertIcon />
          ) : (
            <TaskStatusGlyph status={staleness.liveStatus} />
          )}
        </span>
      ) : null}
      {staleLabel ? <span className="sr-only">{staleLabel}</span> : null}
    </span>
  );
  const preview = (
    <div data-task-cite-preview="true" className="space-y-1 px-3 pt-2">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 text-secondary-label text-2xs">
          {gt`#${{ index: taskCitation.index }} of ${{ total: taskCitation.total }}`}
        </span>
        <span className="shrink-0 text-secondary-label text-2xs">
          {taskCitation.status === "completed"
            ? gt({ context: "task cite status" })`Done`
            : taskCitation.status === "running"
              ? gt({ context: "task cite status" })`In progress`
              : gt({ context: "task cite status" })`Not started`}
        </span>
      </div>
      <blockquote
        className="line-clamp-3 whitespace-pre-wrap border-s-2 border-border ps-2 text-muted-foreground text-xs"
        dir={textDirection(taskCitation.text)}
      >
        {taskCitation.text}
      </blockquote>
    </div>
  );
  return (
    <ContextChip
      kind="citation"
      contentEditable={false}
      data-task-citation-chip="true"
      data-markdown-copy={serializeTaskCitation(taskCitation)}
      className={cn(staleness && "opacity-55 transition-opacity")}
    >
      {composerLabel}
      {commentEditor ? (
        <Popover
          open={commentOpen && !voiceSetupOpen}
          onOpenChange={(open, eventDetails) => {
            if (!open && !settleDraftOnClose(eventDetails.reason)) {
              eventDetails.cancel();
              return;
            }
            commentEditor.onOpenChange(open);
          }}
        >
          <PopoverTrigger
            aria-label={
              taskCitation.comment ? gt`Edit task cite comment` : gt`Add comment to task cite`
            }
            ref={commentTriggerRef}
            data-citation-comment-trigger="true"
            render={<ContextChipAction />}
          >
            <PencilIcon aria-hidden="true" />
          </PopoverTrigger>
          {commentOpen ? (
            <PopoverPopup
              // The editor stays mounted while its voice setup dialog replaces the popover.
              keepMounted
              {...composerFloatingLayerProps}
              // On a phone the soft keyboard shrinks the window; docked on the composer, the
              // editor rises with it above the keyboard.
              {...(coarsePointer
                ? ({
                    side: "top",
                    align: "center",
                    anchor: () =>
                      commentTriggerRef.current?.closest<HTMLElement>(
                        '[data-chat-composer-main-surface="true"]',
                      ) ?? commentTriggerRef.current,
                    collisionAvoidance: { side: "none" },
                    width: "anchor",
                  } as const)
                : ({
                    side: "top",
                    align: "end",
                    width: "md",
                    // A collapsed mobile composer leaves the trigger without a box; anchoring to
                    // nothing pins the popover to the viewport corner, so dock on the surface
                    // like the coarse branch does.
                    anchor: () => {
                      const trigger = commentTriggerRef.current;
                      if (trigger && trigger.getBoundingClientRect().width > 0) return trigger;
                      return (
                        trigger?.closest<HTMLElement>('[data-chat-composer-main-surface="true"]') ??
                        trigger
                      );
                    },
                  } as const))}
              initialFocus={() => {
                // Focus would open the soft keyboard; tapping the field opens it instead.
                if (coarsePointer) return false;
                const input = commentInputRef.current;
                if (input) {
                  input.focus({ preventScroll: true });
                  input.setSelectionRange(input.value.length, input.value.length);
                  input.scrollTop = input.scrollHeight;
                }
                return false;
              }}
              finalFocus={
                commentEditor.onRestoreFocus
                  ? () => {
                      if (!coarsePointer) commentEditor.onRestoreFocus?.();
                      return false;
                    }
                  : undefined
              }
              aria-label={gt`Edit task cite comment`}
              padding="compact"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <AssistantCitationCommentEditor
                initialComment={taskCitation.comment}
                speechTarget={{
                  ownerKey: JSON.stringify([
                    "task-cite",
                    taskCitation.stepId,
                    taskCitation.index,
                    taskCitation.total,
                  ]),
                }}
                preview={preview}
                textareaAriaLabel={gt`Comment on the cited task`}
                inputRef={commentInputRef}
                editorRef={dictationRef}
                onVoiceSetupOpenChange={setVoiceSetupOpen}
                onDraftChange={(comment) => {
                  draftCommentRef.current = comment;
                  commentEditor.onDraftChange?.(comment);
                }}
                onSubmit={(comment) => {
                  if (!commentEditor.onSave(comment)) return false;
                  commentEditor.onOpenChange(false);
                  return true;
                }}
                {...(commentEditor.onSaveAndSend
                  ? {
                      onSubmitAndSend: (comment: string) => {
                        if (!commentEditor.onSaveAndSend?.(comment)) return false;
                        commentEditor.onOpenChange(false);
                        return true;
                      },
                    }
                  : {})}
                onCancel={() => {
                  if (commentEditor.onCancel) {
                    commentEditor.onCancel();
                  } else {
                    commentEditor.onOpenChange(false);
                  }
                }}
              />
            </PopoverPopup>
          ) : null}
        </Popover>
      ) : null}
    </ContextChip>
  );
}

/** The compact quote card a sent message shows for a cited to-do item. */
export function TaskCitationEmbed({
  taskCitation,
  leading,
  trailing,
}: {
  taskCitation: TaskCitation;
  leading: boolean;
  trailing: boolean;
}) {
  const gt = useGT();
  return (
    // One copy boundary for the card and its comment, so a copied card carries the comment once.
    <span
      data-markdown-copy={serializeTaskCitation(taskCitation)}
      className={cn("block", !leading && "mt-[0.65rem]", !trailing && "mb-[0.65rem]")}
    >
      <span
        aria-label={gt`Cited task: ${{ label: taskCitationLabel(omitComment(taskCitation)) }}`}
        className="block min-w-0 rounded-lg bg-black/10 px-2.5 py-1.5 text-sm text-muted-foreground! wrap-break-word dark:bg-black/35"
      >
        <span className="mb-0.5 flex items-center gap-1.5 text-xs font-medium text-foreground/80">
          <TaskStatusGlyph status={taskCitation.status} />
          {gt`#${{ index: taskCitation.index }} of ${{ total: taskCitation.total }}`}
        </span>
        <span className="line-clamp-3" dir={textDirection(taskCitation.text)}>
          {taskCitation.text}
        </span>
      </span>
      {taskCitation.comment ? (
        <span
          className="mt-1.5 block whitespace-pre-wrap"
          dir={textDirection(taskCitation.comment)}
        >
          {taskCitation.comment}
        </span>
      ) : null}
    </span>
  );
}
