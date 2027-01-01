import { it } from "@effect/vitest";
import type { EnvironmentSpeechPostProcessingRequest } from "@t3tools/contracts/speech";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { acceptCleanedTranscript } from "./postProcessing.ts";

const request = (transcript: string, draft: string): EnvironmentSpeechPostProcessingRequest => ({
  options: {
    speechCustomWords: [],
    speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
  },
  transcript,
  draft: { text: draft, selection: { start: draft.length, end: draft.length } },
});

const draft =
  "So, does that mean it would actually be safe to push these as forks of other projects? ";
const transcript = "Are there any license considerations I need to be aware of?";

describe("acceptCleanedTranscript", () => {
  it.effect("returns the cleaned transcript", () =>
    Effect.gen(function* () {
      const result = yield* acceptCleanedTranscript(` ${transcript}\n`, request(transcript, draft));
      expect(result.text).toBe(transcript);
    }),
  );

  it.effect("keeps the raw transcript when the cleanup is empty", () =>
    Effect.gen(function* () {
      const result = yield* acceptCleanedTranscript("  ", request(transcript, draft));
      expect(result.text).toBe(transcript);
    }),
  );

  it.effect("fails when the cleanup returns the draft instead of the new speech", () =>
    Effect.gen(function* () {
      const error = yield* acceptCleanedTranscript(draft, request(transcript, draft)).pipe(
        Effect.flip,
      );
      expect(error).toBeInstanceOf(TextGenerationError);
      expect(error.detail).toContain("already in the draft");
    }),
  );
});
