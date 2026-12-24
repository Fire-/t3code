import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function noneSelectedLabel(resolve: M = mSource) {
  return resolve(msg("None selected"));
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

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => ({
    ...entry,
    text: noneSelected ? noneSelectedLabel(resolve) : entry.text,
  }));
  const preview =
    entries
      .map((entry) => citationsAsPreviewText(entry.text))
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
