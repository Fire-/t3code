import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { EnvironmentSpeechPostProcessingRequest } from "@t3tools/contracts/speech";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, vi } from "vite-plus/test";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SpeechPostProcessing from "./postProcessing.ts";
import * as SpeechRecordings from "./SpeechRecordings.ts";
import * as ConversationTerms from "./vocabulary/ConversationTerms.ts";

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
      const result = yield* SpeechPostProcessing.acceptCleanedTranscript(
        ` ${transcript}\n`,
        request(transcript, draft),
      );
      expect(result.text).toBe(transcript);
    }),
  );

  it.effect("keeps the raw transcript when the cleanup is empty", () =>
    Effect.gen(function* () {
      const result = yield* SpeechPostProcessing.acceptCleanedTranscript(
        "  ",
        request(transcript, draft),
      );
      expect(result.text).toBe(transcript);
    }),
  );

  it.effect("fails when the cleanup returns the draft instead of the new speech", () =>
    Effect.gen(function* () {
      const error = yield* SpeechPostProcessing.acceptCleanedTranscript(
        draft,
        request(transcript, draft),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(TextGenerationError);
      expect(error.detail).toContain("already in the draft");
    }),
  );
});

const recordingRequest: EnvironmentSpeechPostProcessingRequest = {
  options: {
    speechCustomWords: [],
    speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
  },
  transcript: "compare it with quinn",
  draft: { text: "Earlier text. ", selection: { start: 14, end: 14 } },
};

it.effect("keeps the exact prompt cleanup sent with the cleanup record", () =>
  Effect.gen(function* () {
    const prompts: Array<string> = [];
    const kept: Array<SpeechRecordings.SpeechCleanupDetails> = [];
    const runner: TextGenerationOperations.Runner = (input) =>
      Effect.sync(() => {
        prompts.push(input.prompt);
      }).pipe(
        Effect.andThen(
          TextGenerationOperations.decodeJsonReply(
            input,
            "Test",
            '{"transcription":"Compare it with Qwen."}',
          ),
        ),
      );
    const layer = SpeechPostProcessing.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            TextGeneration.TextGeneration,
            TextGenerationOperations.fromRunner("Test", runner),
          ),
          Layer.succeed(
            SpeechRecordings.SpeechRecordings,
            SpeechRecordings.SpeechRecordings.of({
              enabled: Effect.succeed(true),
              keepRecording: () => Effect.void,
              keepCleanup: (details) =>
                Effect.sync(() => {
                  kept.push(details);
                }),
            }),
          ),
          Layer.succeed(
            ConversationTerms.ConversationTerms,
            ConversationTerms.ConversationTerms.of({
              top: () => Effect.succeed([]),
              ready: Effect.void,
            }),
          ),
          ProviderRegistry.layerEmpty,
          ServerSettings.ServerSettingsService.layerTest(),
          NodeServices.layer,
        ),
      ),
    );
    yield* Effect.flatMap(SpeechPostProcessing.SpeechPostProcessing, (cleanup) =>
      cleanup.process(recordingRequest),
    ).pipe(Effect.provide(layer));
    yield* Effect.promise(() => vi.waitFor(() => expect(kept).toHaveLength(1)));
    expect(prompts).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      transcript: "compare it with quinn",
      draft: "Earlier text. ",
      output: "Compare it with Qwen.",
    });
    expect(prompts[0]!.startsWith(kept[0]!.prompt)).toBe(true);
    expect(kept[0]!.prompt).toContain("<transcript>\ncompare it with quinn\n</transcript>");
  }),
);

const makeHarness = (terms: ReadonlyArray<string>) => {
  const prompts: Array<string> = [];
  const lookups: Array<Parameters<ConversationTerms.ConversationTerms["Service"]["top"]>[0]> = [];
  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.sync(() => {
      prompts.push(request.prompt);
    }).pipe(
      Effect.andThen(
        TextGenerationOperations.decodeJsonReply(
          request,
          "Test",
          '{"transcription":"Compare it with Qwen."}',
        ),
      ),
    );
  const layer = SpeechPostProcessing.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          TextGeneration.TextGeneration,
          TextGenerationOperations.fromRunner("Test", runner),
        ),
        Layer.succeed(
          ConversationTerms.ConversationTerms,
          ConversationTerms.ConversationTerms.of({
            top: (input) =>
              Effect.sync(() => {
                lookups.push(input);
                return terms;
              }),
            ready: Effect.void,
          }),
        ),
        ProviderRegistry.layerEmpty,
        ServerSettings.ServerSettingsService.layerTest(),
        NodeServices.layer,
      ),
    ),
  );
  return { prompts, lookups, layer };
};

const vocabularyRequest = (
  input: {
    readonly conversation?: EnvironmentSpeechPostProcessingRequest["conversation"];
    readonly dictionary?: ReadonlyArray<string>;
    readonly citedText?: string;
  } = {},
): EnvironmentSpeechPostProcessingRequest => ({
  options: {
    speechCustomWords: (input.dictionary ?? []).map((term) => ({ term, aliases: [] })),
    speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
  },
  transcript: "compare it with quinn",
  draft: { text: "", selection: { start: 0, end: 0 } },
  ...(input.conversation ? { conversation: input.conversation } : {}),
  ...(input.citedText ? { citedText: input.citedText } : {}),
});

it.effect(
  "gives cleanup the dictionary and the terms of the conversation being dictated into",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness(["Qwen", "Parakeet", "cliproxyapi"]);
      const threadId = ThreadId.make("thread-1");
      const projectId = ProjectId.make("project-1");
      const result = yield* Effect.flatMap(SpeechPostProcessing.SpeechPostProcessing, (cleanup) =>
        cleanup.process(
          vocabularyRequest({ conversation: { threadId, projectId }, dictionary: ["CLIProxyAPI"] }),
        ),
      ).pipe(Effect.provide(harness.layer));
      expect(result.text).toBe("Compare it with Qwen.");
      expect(harness.lookups).toEqual([{ threadId, projectId, limit: 100 }]);
      expect(harness.prompts).toHaveLength(1);
      expect(harness.prompts[0]).toContain(
        "<conversation_terms>\nCLIProxyAPI, Qwen, Parakeet\n</conversation_terms>\n",
      );
      expect(harness.prompts[0]!.indexOf("<conversation_terms>")).toBeLessThan(
        harness.prompts[0]!.indexOf("<transcript>"),
      );
    }),
);

it.effect("reads no conversation terms for dictation outside a conversation", () =>
  Effect.gen(function* () {
    const harness = makeHarness(["Qwen"]);
    yield* Effect.flatMap(SpeechPostProcessing.SpeechPostProcessing, (cleanup) =>
      cleanup.process(vocabularyRequest()),
    ).pipe(Effect.provide(harness.layer));
    expect(harness.lookups).toEqual([]);
    expect(harness.prompts[0]).not.toContain("conversation_terms");
    expect(harness.prompts[0]).not.toContain("cited_text");
  }),
);

it.effect("gives cleanup the passage a citation comment is about, before the transcript", () =>
  Effect.gen(function* () {
    const harness = makeHarness([]);
    yield* Effect.flatMap(SpeechPostProcessing.SpeechPostProcessing, (cleanup) =>
      cleanup.process(vocabularyRequest({ citedText: "Qwen 3 ASR takes a context prompt." })),
    ).pipe(Effect.provide(harness.layer));
    const prompt = harness.prompts[0]!;
    expect(prompt).toContain("<cited_text>\nQwen 3 ASR takes a context prompt.\n</cited_text>\n");
    expect(prompt.indexOf("<cited_text>")).toBeLessThan(prompt.indexOf("<transcript>"));
  }),
);
