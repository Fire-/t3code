import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  EnvironmentId,
  type AssistantCitation,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  use,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type RefObject,
  type ReactNode,
} from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { textDirection } from "~/textDirection";

import { ComposerContextActionsContext } from "../composerContextActions";
import { Button } from "../ui/button";

/** Lets the popover finish a running dictation, instead of discarding it, when it is dismissed. */
export type AssistantCitationCommentDictation = {
  /** False when nothing is being dictated; otherwise `settle` gets the comment once it is transcribed. */
  finish: (settle: (comment: string) => void) => boolean;
  /** Whether speech is being recorded or transcribed into the comment. */
  active: () => boolean;
};

export function AssistantCitationCommentEditor({
  citation,
  initialComment,
  preview,
  ownerKey,
  textareaAriaLabel,
  inputRef,
  onSubmit,
  onSubmitAndSend,
  onCancel,
  onDraftChange,
  onVoiceSetupOpenChange,
  dictationRef,
}: {
  citation?: AssistantCitation | undefined;
  /** Initial comment for a cite-less editor, such as a task cite's. */
  initialComment?: string | undefined;
  /** Shown above the textarea when the quoted text is not visible beside the editor. */
  preview?: ReactNode | undefined;
  /** Overrides the citation-derived dictation owner key. */
  ownerKey?: string | undefined;
  textareaAriaLabel?: string | undefined;
  inputRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  onSubmit: (comment: string) => boolean;
  onSubmitAndSend?: ((comment: string) => boolean) | undefined;
  onCancel: () => void;
  onDraftChange?: ((comment: string) => void) | undefined;
  onVoiceSetupOpenChange?: ((open: boolean) => void) | undefined;
  dictationRef?: Ref<AssistantCitationCommentDictation> | undefined;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [comment, setComment] = useState(citation?.comment ?? initialComment ?? "");
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef ?? localInputRef;
  const { environmentId: contextEnvironmentId, projectId } = use(ComposerContextActionsContext);
  const speechEnvironmentId = contextEnvironmentId ?? citation?.environmentId ?? null;
  const updateComment = (text: string) => {
    setComment(text);
    onDraftChange?.(text);
  };
  const speech = useTextFieldSpeech({
    // A cite-less editor without an environment cannot dictate; the field stays typeable.
    environmentId: speechEnvironmentId ?? EnvironmentId.make("environment/unavailable"),
    disabled: speechEnvironmentId === null,
    projectId,
    ownerKey:
      ownerKey ??
      JSON.stringify([
        "citation",
        speechEnvironmentId,
        citation?.threadId,
        citation?.messageId,
        citation?.start,
        citation?.end,
      ]),
    text: comment,
    textareaRef,
    onTextChange: updateComment,
  });
  const setupOpen = speech.setup.open;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the citation popover open while the voice setup dialog owns focus
  useEffect(() => {
    onVoiceSetupOpenChange?.(setupOpen);
    return () => onVoiceSetupOpenChange?.(false);
  }, [onVoiceSetupOpenChange, setupOpen]);
  useImperativeHandle(dictationRef, () => ({
    finish: (settle) => {
      if (!speech.blocksSubmission || speech.preparing) return false;
      speech.submitAfterDictation(settle);
      return true;
    },
    active: () => speech.blocksSubmission || speech.preparing,
  }));
  const commentTooLong = comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const submit = () => {
    speech.submitAfterDictation((text) => {
      if (text.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH) onSubmit(text);
    });
  };
  // One tap answers a cited question; a typed comment follows the reply.
  const submitQuickReply = (reply: string) => {
    speech.submitAfterDictation((text) => {
      const typed = text.trim();
      const answer = typed ? `${reply}. ${typed}` : reply;
      if (answer.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH) onSubmit(answer);
    });
  };
  const quickReplies = [
    { label: gt({ context: "quick reply to a cited question" })`Yes` },
    { label: gt({ context: "quick reply to a cited question" })`No` },
    {
      label: gt({ context: "quick reply, short for: go with your recommendation" })`Rec`,
      reply: gt`Go with your recommendation`,
      ariaLabel: gt`Rec: go with your recommendation`,
    },
    { label: gt({ context: "quick reply to a cited question" })`Later` },
  ];
  const submitAndSend = () => {
    speech.submitAfterDictation((text) => {
      if (text.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH) (onSubmitAndSend ?? onSubmit)(text);
    });
  };

  return (
    <div
      data-citation-comment-editor="true"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (speech.state.phase !== "idle") speech.cancel();
          else onCancel();
        }
      }}
    >
      {preview}
      <textarea
        ref={textareaRef}
        readOnly={speech.freezesEditor}
        aria-label={textareaAriaLabel ?? gt`Comment on selected text`}
        aria-description={gt`Enter to save the citation comment; Command/Ctrl+Enter to save and send; Shift+Enter for a new line.`}
        aria-invalid={commentTooLong || undefined}
        placeholder={gt`Add an optional comment...`}
        rows={2}
        dir={textDirection(comment)}
        className="field-sizing-content block max-h-40 min-h-16 w-full resize-none bg-transparent px-1 py-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
        value={comment}
        onChange={(event) => updateComment(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            if (event.metaKey || event.ctrlKey) {
              submitAndSend();
            } else {
              submit();
            }
          }
        }}
      />
      {commentTooLong ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          <T>
            Comments can contain up to{" "}
            <Var>{ASSISTANT_CITATION_MAX_COMMENT_LENGTH.toLocaleString(locale)}</Var> characters.
          </T>
        </p>
      ) : null}
      <div role="group" aria-label={gt`Quick replies`} className="mt-1 flex flex-wrap gap-1.5">
        {quickReplies.map((quick) => (
          <Button
            key={quick.label}
            variant="outline"
            size="xs"
            // Like Cancel, out of the Tab order: Tab then Enter from the comment must save it.
            tabIndex={-1}
            disabled={speech.preparing || (commentTooLong && !speech.blocksSubmission)}
            aria-label={quick.ariaLabel}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => submitQuickReply(quick.reply ?? quick.label)}
          >
            {quick.label}
          </Button>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <TextFieldSpeechControls speech={speech} />
        {/* Wrap as a pair so the recording pill never pushes Save alone onto a new row under Cancel. */}
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="xs"
            // Escape cancels; keep Tab from the comment on Save so Enter cannot discard a new citation.
            tabIndex={-1}
            onPointerDown={(event) => event.preventDefault()}
            onClick={onCancel}
          >
            <T>Cancel</T>
          </Button>
          <Button
            size="xs"
            disabled={speech.preparing || (commentTooLong && !speech.blocksSubmission)}
            onPointerDown={(event) => event.preventDefault()}
            onClick={submit}
          >
            {commentTooLong
              ? gt`Shorten comment`
              : gt({ context: "verb, saves the comment" })`Save`}
          </Button>
        </div>
      </div>
    </div>
  );
}
