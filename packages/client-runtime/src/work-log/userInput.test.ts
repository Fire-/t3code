import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerText } from "@t3tools/shared/questionAnswers";

import { getQuestionAnswerHistory } from "./userInput.js";

const citation = (text: string, comment?: string) =>
  serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment-local"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...(comment === undefined ? {} : { comment }),
  });

// Shape the web client submits for an answer holding a review-comment chip.
describe("question answer display", () => {
  it("shows quoted responses in the preview as their text and comment, not their links", () => {
    const answer = `${citation("Missing ffmpeg looks like nothing wrong", "fix please")} ${citation(
      "genuine",
    )}  and the rest too`;
    const preview = getQuestionAnswerHistory(
      {
        requestId: "request-1",
        answers: { q1: answer },
        attachmentsByQuestionId: {},
        questionTextById: { q1: "Which suggestions should I apply?" },
      },
      undefined,
    ).preview;

    expect(preview).toBe("“Missing ffmpeg looks…” fix please “genuine” and the rest too");
  });
});

// agy's ask_question submits 1-based option values that differ from the labels shown.
const numberedQuestion = {
  id: "q1",
  header: "Question 1",
  question: "What should happen next?",
  options: [
    { label: "Add focused tests", description: "Add focused tests", value: "1" },
    { label: "Refactor the module", description: "Refactor the module", value: "2" },
  ],
};

describe("answers to questions whose option values differ from their labels", () => {
  it("shows the picked option labels, not the submitted values", () => {
    expect(getQuestionAnswerText("1", numberedQuestion)).toBe("Add focused tests");
    expect(getQuestionAnswerText(["1", "2"], numberedQuestion)).toBe(
      "Add focused tests, Refactor the module",
    );
    expect(
      getQuestionAnswerHistory(
        {
          requestId: "request-1",
          answers: { q1: "1" },
          attachmentsByQuestionId: {},
          questionTextById: { q1: "What should happen next?" },
        },
        [numberedQuestion],
      ).preview,
    ).toBe("Add focused tests");
  });
});
