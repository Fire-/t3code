import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { EnvironmentSpeechPostProcessingRequest } from "@t3tools/contracts/speech";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SpeechPostProcessing from "./postProcessing.ts";
import * as ConversationTerms from "./vocabulary/ConversationTerms.ts";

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

const request = (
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
          request({ conversation: { threadId, projectId }, dictionary: ["CLIProxyAPI"] }),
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
      cleanup.process(request()),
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
      cleanup.process(request({ citedText: "Qwen 3 ASR takes a context prompt." })),
    ).pipe(Effect.provide(harness.layer));
    const prompt = harness.prompts[0]!;
    expect(prompt).toContain("<cited_text>\nQwen 3 ASR takes a context prompt.\n</cited_text>\n");
    expect(prompt.indexOf("<cited_text>")).toBeLessThan(prompt.indexOf("<transcript>"));
  }),
);
