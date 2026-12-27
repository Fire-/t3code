import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { createRef, useState } from "react";
import { expect, it } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  findAssistantCitationSourceAnchor,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { act, render } from "../../test/render";
import { AssistantSelectionToolbar } from "./chat/AssistantSelectionToolbar";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};
const promptBefore = `See ${serializeAssistantCitation(citation)} `;

function Composer({
  question,
  editorRef,
  disabled = false,
  send = "clears",
  initialPrompt = promptBefore,
  replyText = "hello world",
  withSelectionToolbar = false,
}: {
  question: boolean;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  disabled?: boolean;
  send?: "clears" | "blocked" | "refusedLater";
  initialPrompt?: string;
  replyText?: string;
  withSelectionToolbar?: boolean;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [cursor, setCursor] = useState(0);
  const [answer, setAnswer] = useState("");
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const insertCitation = (
    cited: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => {
    const citationText = `${serializeAssistantCitation(cited)} `;
    const boundary = prompt.length > 0 && !/\s$/.test(prompt) ? " " : "";
    const nextValue = `${prompt}${boundary}${citationText}`;
    editorRef.current?.requestCitationComment({
      previousValue: prompt,
      value: nextValue,
      citationStart: prompt.length + boundary.length,
      sourceAnchor,
      insertedSpaces: { before: boundary !== "", after: true },
    });
    setPrompt(nextValue);
    setCursor(nextValue.length);
    return true;
  };
  const citeSelection = () => {
    const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
    if (!sourceAnchor) throw new Error("Citation source did not resolve");
    insertCitation(citation, sourceAnchor);
  };
  return (
    <>
      <div ref={setViewport} data-assistant-citation-viewport="">
        <p
          className="whitespace-pre-wrap"
          data-assistant-citation-source={citation.messageId}
          data-assistant-citation-environment={citation.environmentId}
          data-assistant-citation-thread={citation.threadId}
        >
          {replyText}
        </p>
      </div>
      {withSelectionToolbar ? (
        <AssistantSelectionToolbar
          viewport={viewport}
          isWorking={false}
          threadRef={{
            environmentId: citation.environmentId,
            threadId: citation.threadId,
          }}
          onCite={insertCitation}
        />
      ) : null}
      <button type="button" onClick={citeSelection}>
        Cite
      </button>
      <output data-prompt={prompt} data-answer={answer} />
      <ComposerPromptEditor
        editorRef={editorRef}
        value={question ? answer : prompt}
        cursor={question ? 0 : cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={disabled}
        placeholder=""
        onChange={(next, nextCursor) => {
          if (question) {
            setAnswer(next);
          } else {
            setPrompt(next);
            setCursor(nextCursor);
          }
        }}
        onCitationDraftSave={(replacedValue, savedValue) => {
          if (replacedValue === prompt) setPrompt(savedValue);
        }}
        onCitationSubmitAndSend={() => {
          if (send === "blocked") return false;
          if (send === "clears") setPrompt("");
          return true;
        }}
        onPaste={() => {}}
      />
    </>
  );
}

it("clears the sent prompt when an empty citation comment sends it", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} />);

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptBefore,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "");
});

it("keeps the following word whole when typing after a citation saved mid-text", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const promptMidText = `See ${serializeAssistantCitation(citation)} world`;
  await using screen = await render(
    <Composer question={false} editorRef={editorRef} initialPrompt={promptMidText} />,
  );

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See world",
      value: promptMidText,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("note{Enter}");
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await userEvent.keyboard("x");

  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute(
      "data-prompt",
      `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "note"))}x world`,
    );
});

it("keeps the citation comment open and draft intact when undoing past the comment's own edits", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(
    <Composer question={false} editorRef={editorRef} initialPrompt="" />,
  );
  const expectedCitedPrompt = `my draft message ${serializeAssistantCitation(citation)} `;

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("my draft message");
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", "my draft message");

  await userEvent.click(screen.getByRole("button", { name: "Cite" }));
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", expectedCitedPrompt);

  await userEvent.keyboard("ab");
  await expect.element(comment).toHaveValue("ab");

  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.element(comment).toHaveValue("");
  await expect.element(comment).toHaveFocus();

  // Undoing past the comment field's own history must not undo the unfocused composer.
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.element(comment).toBeInTheDocument();
  await expect.element(comment).toHaveFocus();
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", expectedCitedPrompt);

  // Redo in the comment field still restores the undone comment text.
  await userEvent.keyboard("{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}");
  await expect.element(comment).toHaveValue("ab");
});

it("shows the whole cited reply text above the comment textarea", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const longReply = [
    "Line one of the assistant reply that the user selected.",
    "Line two adds more context to the quoted passage.",
    "Line three fills out the third visible preview line.",
    "Line four stays visible in the popover preview.",
    "Line five stays intact in the saved citation itself.",
  ].join("\n");
  await using screen = await render(
    <Composer
      question={false}
      editorRef={editorRef}
      initialPrompt=""
      replyText={longReply}
      withSelectionToolbar
    />,
  );

  const source = screen.container.querySelector<HTMLElement>("[data-assistant-citation-source]")!;
  await act(async () => {
    const range = document.createRange();
    range.selectNodeContents(source);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });

  await userEvent.click(page.getByRole("button", { name: "Cite selection in composer" }));

  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();

  const editor = document.querySelector<HTMLElement>('[data-citation-comment-editor="true"]')!;
  const preview = editor.querySelector<HTMLElement>('[data-citation-comment-preview="true"]')!;
  const textarea = editor.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Comment on selected text"]',
  )!;
  expect(preview).not.toBeNull();
  await expect.element(page.elementLocator(preview)).toBeVisible();
  expect(preview.textContent).toBe(longReply);
  expect(preview.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(preview.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    textarea.getBoundingClientRect().top,
  );
  expect(getComputedStyle(preview).webkitLineClamp).toBe("none");
  expect(getComputedStyle(preview).overflowY).toBe("auto");

  await userEvent.keyboard("looks good{Enter}");
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(screen.getByRole("status")).toHaveAttribute(
    "data-prompt",
    `${serializeAssistantCitation({
      ...citation,
      text: longReply,
      start: 0,
      end: longReply.length,
      comment: "looks good",
    })} `,
  );
});
