import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function userInputRequestQuestions(
  item: OrchestrationV2TurnItem | undefined,
): ReadonlyArray<AnsweredQuestion> | undefined {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

// Short, so the user's own words after a quote stay on the one-line preview.
const PREVIEW_QUOTE_LENGTH = 24;

function previewQuote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const characters = Array.from(flat);
  if (characters.length <= PREVIEW_QUOTE_LENGTH) return flat;
  const cut = characters.slice(0, PREVIEW_QUOTE_LENGTH).join("");
  const wordEnd = cut.lastIndexOf(" ");
  return `${(wordEnd > 0 ? cut.slice(0, wordEnd) : cut).trimEnd()}…`;
}

function citationsAsPreviewText(text: string): string {
  let result = "";
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    result += `${text.slice(cursor, start)}“${previewQuote(citation.text)}”`;
    if (citation.comment) result += ` ${citation.comment}`;
    cursor = end;
  }
  return result + text.slice(cursor);
}

export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload,
  questions?: ReadonlyArray<AnsweredQuestion>,
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      citationsAsPreviewText(
        getQuestionAnswerText(
          value,
          questions?.find((question) => question.id === questionId),
        ),
      ),
    )
    .filter(Boolean);
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return (
    answers.length > 0
      ? answers.join(" · ")
      : attachments.length > 0
        ? attachments.join(", ")
        : Object.values(answer.questionTextById ?? {}).join(" · ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
