import { describe, expect, it } from "vite-plus/test";

import {
  buildTranscriptionPostProcessingPrompt,
  repeatsDraftText,
} from "./TranscriptionPostProcessing.ts";

const draft =
  "So, does that mean it would actually be safe to push these as forks of other projects? ";
const transcript = "Are there any license considerations I need to be aware of?";

describe("buildTranscriptionPostProcessingPrompt", () => {
  it("ends with the transcript, after the draft", () => {
    const prompt = buildTranscriptionPostProcessingPrompt("Clean it.", transcript, {
      text: draft,
      selection: { start: draft.length, end: draft.length },
    });
    expect(prompt.indexOf("<transcript>")).toBeGreaterThan(prompt.indexOf("</composer_after>"));
    expect(prompt.endsWith(`<transcript>\n${transcript}\n</transcript>`)).toBe(true);
  });
});

describe("repeatsDraftText", () => {
  it("flags a result that returns the draft instead of the new speech", () => {
    expect(
      repeatsDraftText(
        "So, does that mean it would actually be safe to push these as forks of other projects?",
        transcript,
        draft,
      ),
    ).toBe(true);
  });

  it("flags a result that prepends the draft to the new speech", () => {
    expect(repeatsDraftText(`${draft}${transcript}`, transcript, draft)).toBe(true);
  });

  it("flags a repeated sentence from the text after the cursor", () => {
    expect(
      repeatsDraftText(
        "Then we can deploy it tonight.",
        "and then",
        "First check the build. Then we can deploy it tonight.",
      ),
    ).toBe(true);
  });

  it("accepts a cleaned version of the new speech", () => {
    expect(
      repeatsDraftText(
        transcript,
        "are there any license considerations i need to be aware of",
        draft,
      ),
    ).toBe(false);
  });

  it("accepts speech that says a draft sentence again", () => {
    expect(
      repeatsDraftText(
        "Does that mean it would actually be safe to push these as forks of other projects?",
        "does that mean it would actually be safe to push these as forks of other project",
        draft,
      ),
    ).toBe(false);
  });

  it("accepts a draft sentence the cleanup restored from a misheard transcript", () => {
    expect(
      repeatsDraftText(
        "Use the Effect runtime layer here.",
        "use the effort runtime layer here",
        "We should use the Effect runtime layer here.",
      ),
    ).toBe(false);
  });

  it("ignores short draft sentences", () => {
    expect(repeatsDraftText("Thanks! Ship it.", "ship it", "Thanks! ")).toBe(false);
  });

  it("accepts any result when the draft is empty", () => {
    expect(repeatsDraftText(transcript, transcript, "")).toBe(false);
  });
});
