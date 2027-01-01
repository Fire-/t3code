import {
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type EnvironmentSpeechPostProcessingRequest,
} from "@t3tools/contracts/speech";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  buildTranscriptionPostProcessingPrompt,
  repeatsDraftText,
} from "../textGeneration/TranscriptionPostProcessing.ts";
import {
  applySpeechAliases,
  mergeSpeechVocabulary,
  normalizeSpeechCustomWords,
  SPEECH_VOCABULARY_LIMIT,
} from "./customWords.ts";
import * as DictationLog from "./DictationLog.ts";
import * as SpeechRecordings from "./SpeechRecordings.ts";
import { SpeechOperationError } from "./SpeechService.ts";
import * as ConversationTerms from "./vocabulary/ConversationTerms.ts";

export class SpeechPostProcessing extends Context.Service<
  SpeechPostProcessing,
  {
    readonly process: (
      input: EnvironmentSpeechPostProcessingRequest,
    ) => Effect.Effect<{ readonly text: string }, SpeechOperationError>;
  }
>()("t3/speech/postProcessing/SpeechPostProcessing") {}

/**
 * Picks the text to insert from a cleanup result. An empty result keeps the raw transcript; a
 * result that repeats the draft fails so the client inserts the raw transcript and shows why.
 */
export const acceptCleanedTranscript = (
  generated: string,
  input: EnvironmentSpeechPostProcessingRequest,
): Effect.Effect<{ readonly text: string }, TextGenerationError> => {
  const text = generated.trim();
  if (text.length === 0) return Effect.succeed({ text: input.transcript });
  if (repeatsDraftText(text, input.transcript, input.draft.text)) {
    return Effect.fail(
      new TextGenerationError({
        operation: "generateTranscriptionPostProcessing",
        detail:
          "The cleanup model returned text that is already in the draft instead of the new speech.",
      }),
    );
  }
  return Effect.succeed({ text: applySpeechAliases(text, input.options.speechCustomWords) });
};

const make = Effect.gen(function* () {
  const dictations = yield* DictationLog.DictationLog;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const recordings = yield* Effect.serviceOption(SpeechRecordings.SpeechRecordings);
  const conversationTerms = yield* ConversationTerms.ConversationTerms;
  return SpeechPostProcessing.of({
    process: Effect.fn("SpeechPostProcessing.process")(
      function* (input) {
        if (input.transcript.trim().length === 0) return { text: input.transcript };
        const settings = yield* settingsService.getSettings;
        const providers = yield* providerRegistry.getProviders;
        const { mode, customInstructions } = input.options.speechPostProcessingPrompt;
        const instructions =
          (mode === "custom" ? customInstructions.trim() : "") ||
          DEFAULT_SPEECH_POST_PROCESSING_PROMPT;
        // Providers run in a working directory; cleanup must not read a checkout.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-voice-cleanup-" });
        const modelSelection = resolveSpeechPostProcessingModelSelection(settings, providers);
        const threadTerms = input.conversation
          ? yield* conversationTerms.top({
              threadId: input.conversation.threadId,
              projectId: input.conversation.projectId,
              limit: SPEECH_VOCABULARY_LIMIT,
            })
          : [];
        const dictionary = normalizeSpeechCustomWords(input.options.speechCustomWords);
        const prompt = buildTranscriptionPostProcessingPrompt(
          instructions,
          input.transcript,
          input.draft,
          input.options.speechCorrectionWord,
          {
            terms: mergeSpeechVocabulary(dictionary.terms, threadTerms),
            citedText: input.citedText,
          },
        );
        const generated = yield* textGeneration.generateTranscriptionPostProcessing({
          cwd,
          prompt,
          modelSelection,
        });
        if (Option.isSome(recordings)) {
          const cleanedBy = generated.modelSelection ?? modelSelection;
          yield* recordings.value
            .keepCleanup({
              transcript: input.transcript,
              draft: input.draft?.text ?? null,
              output: generated.transcription,
              instructions:
                instructions === DEFAULT_SPEECH_POST_PROCESSING_PROMPT ? "default" : "custom",
              prompt,
              model: `${cleanedBy.instanceId}/${cleanedBy.model}`,
            })
            .pipe(Effect.forkDetach);
        }
        return yield* acceptCleanedTranscript(generated.transcription, input);
      },
      Effect.scoped,
      Effect.mapError((cause) => new SpeechOperationError({ operation: "post-processing", cause })),
      (cleanup, input) =>
        dictations.trackCleanup(
          input.transcript,
          Effect.all([settingsService.getSettings, providerRegistry.getProviders]).pipe(
            Effect.map(([settings, providers]) => {
              const selection = resolveSpeechPostProcessingModelSelection(settings, providers);
              return `${selection.instanceId}/${selection.model}`;
            }),
          ),
          cleanup,
        ),
    ),
  });
});

export const layer = Layer.effect(SpeechPostProcessing, make);
