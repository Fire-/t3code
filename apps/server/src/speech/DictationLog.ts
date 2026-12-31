import {
  DictationUsageError,
  type DictationUsage,
  type DictationUsageBucket,
  type DictationUsageInput,
} from "@t3tools/contracts/dictation";
import { UsageDay } from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { makeUsageDayFormatter } from "../usage/usageAggregation.ts";

const HOUR_MS = 60 * 60_000;
// A cleanup follows its transcription at once; this only bounds dictations that never get one.
const MAX_AWAITING_CLEANUP = 32;

/** One dictation. Text, audio, drafts and vocabulary stay out: encoding drops unlisted fields. */
export const DictationLogEntry = Schema.Struct({
  time: Schema.String,
  audioMs: Schema.Number,
  words: Schema.Number,
  model: Schema.String,
  kind: Schema.String,
  language: Schema.String,
  cleanupModel: Schema.NullOr(Schema.String),
  /** Null for entries seeded from kept recordings, which do not say how cleanup ended. */
  cleanupResult: Schema.NullOr(Schema.Literals(["cleaned", "kept raw", "failed", "skipped"])),
  source: Schema.optionalKey(Schema.Literals(["web", "desktop", "mobile app"])),
});
export type DictationLogEntry = typeof DictationLogEntry.Type;

const encodeEntry = Schema.encodeEffect(Schema.fromJsonString(DictationLogEntry));
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(DictationLogEntry));

// The only fields the import reads from a kept recording and its cleanup.
const decodeRecording = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      createdAt: Schema.String,
      durationMs: Schema.Number,
      kind: Schema.String,
      modelId: Schema.String,
      language: Schema.String,
      stages: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);
const decodeRecordedCleanup = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ model: Schema.String })),
);

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function countWords(text: string): number {
  let words = 0;
  for (const segment of wordSegmenter.segment(text)) if (segment.isWordLike) words++;
  return words;
}

/** The request's client, from its User-Agent. */
export function dictationSource(userAgent: string | undefined): DictationLogEntry["source"] {
  if (!userAgent) return undefined;
  if (/\bElectron\//.test(userAgent)) return "desktop";
  if (userAgent.startsWith("Mozilla/")) return "web";
  return /okhttp|CFNetwork|Expo/i.test(userAgent) ? "mobile app" : undefined;
}

export const DictationSource = Context.Reference<DictationLogEntry["source"]>(
  "t3/speech/DictationSource",
  { defaultValue: () => undefined },
);

/** The length of an M4A upload from its movie header, so logging it needs no decode. */
export function m4aDurationMs(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const findBox = (type: string, start: number, end: number) => {
    for (let at = start; at + 8 <= end;) {
      const large = view.getUint32(at) === 1 && at + 16 <= end;
      const size = large ? Number(view.getBigUint64(at + 8)) : view.getUint32(at) || end - at;
      if (size < 8 || at + size > end) return undefined;
      const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
      if (name === type) return { start: at + (large ? 16 : 8), end: at + size };
      at += size;
    }
    return undefined;
  };
  const movie = findBox("moov", 0, bytes.byteLength);
  const header = movie && findBox("mvhd", movie.start, movie.end);
  if (!header || header.end - header.start < 20) return 0;
  const wide = view.getUint8(header.start) === 1;
  if (wide && header.end - header.start < 32) return 0;
  const timescale = view.getUint32(header.start + (wide ? 20 : 12));
  const duration = wide
    ? Number(view.getBigUint64(header.start + 24))
    : view.getUint32(header.start + 16);
  return timescale ? Math.round((duration / timescale) * 1000) : 0;
}

/** Sums entries into the window's days, or hours, as the viewer's time zone sees them. */
export function aggregateDictations(
  entries: Iterable<DictationLogEntry>,
  input: DictationUsageInput,
): ReadonlyArray<DictationUsageBucket> {
  const toDay = makeUsageDayFormatter(input.timeZone);
  const hourly = input.resolution === "hour";
  const sinceMs = Date.parse(input.sinceTime ?? "");
  const untilMs = Date.parse(input.untilTime ?? "");
  const buckets = new Map<string, DictationUsageBucket>();
  for (const entry of entries) {
    const at = Date.parse(entry.time);
    const day = toDay(at);
    if (day === null) continue;
    let hourStart: string | undefined;
    if (hourly) {
      if (!(at >= sinceMs && at < untilMs)) continue;
      // Rolling hours from the window's start, matching the rest of the Usage page.
      hourStart = DateTime.formatIso(
        DateTime.makeUnsafe(sinceMs + Math.floor((at - sinceMs) / HOUR_MS) * HOUR_MS),
      );
    } else if (day < input.sinceDay || day > input.untilDay) continue;
    const key = JSON.stringify([hourStart ?? day, entry.model, entry.cleanupModel]);
    const bucket = buckets.get(key);
    buckets.set(key, {
      day: UsageDay.make(day),
      ...(hourStart === undefined ? {} : { hourStart }),
      model: entry.model,
      cleanupModel: entry.cleanupModel,
      dictations: (bucket?.dictations ?? 0) + 1,
      audioMs: (bucket?.audioMs ?? 0) + Math.max(0, Math.round(entry.audioMs)),
      words: (bucket?.words ?? 0) + Math.max(0, Math.round(entry.words)),
    });
  }
  return [...buckets.values()];
}

export interface FinishedTranscription {
  /** Kept in memory only, to match the cleanup request that follows. */
  readonly transcript: string;
  readonly audioMs: number;
  readonly model: string;
  readonly kind: "stream" | "batch";
  readonly language: string;
}

export interface DictationLogShape {
  /** Logs a finished transcription. The write happens in the background. */
  readonly transcribed: (transcription: FinishedTranscription) => Effect.Effect<void>;
  /** Runs the cleanup of a logged transcript and logs how it ended. */
  readonly trackCleanup: <A extends { readonly text: string }, E, R, ModelError>(
    transcript: string,
    model: Effect.Effect<string, ModelError>,
    cleanup: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly usage: (
    input: DictationUsageInput,
  ) => Effect.Effect<DictationUsage, DictationUsageError>;
}

/** Always-on log of how much was dictated. A no-op unless the server provides `layer`. */
export const DictationLog = Context.Reference<DictationLogShape>("t3/speech/DictationLog", {
  defaultValue: () => ({
    transcribed: () => Effect.void,
    trackCleanup: (_transcript, _model, cleanup) => cleanup,
    usage: () => Effect.succeed({ buckets: [] }),
  }),
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const directory = path.join(config.stateDir, "speech");
  const file = path.join(directory, "dictation-log.jsonl");
  const recordings = path.join(directory, "recordings");
  // One writer or reader at a time, so an entry's update lands after it and none sees half an import.
  const lock = yield* Semaphore.make(1);
  const awaitingCleanup = new Map<string, DictationLogEntry>();

  // Imports the recordings kept before this log existed. The log's presence means it has run.
  const seed = Effect.fn("DictationLog.seed")(function* () {
    if (yield* fs.exists(file)) return;
    const names = yield* fs.readDirectory(recordings).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    const sorted = names.filter((name) => name.endsWith(".json")).sort();
    const read = (name: string) =>
      fs.readFileString(path.join(recordings, name)).pipe(Effect.orElseSucceed(() => ""));
    const lines: string[] = [];
    for (const [index, name] of sorted.entries()) {
      if (name.endsWith("-cleanup.json")) continue;
      const recording = decodeRecording(yield* read(name));
      if (Option.isNone(recording)) continue;
      const { createdAt, durationMs, kind, modelId, language, stages } = recording.value;
      const next = sorted[index + 1];
      const cleanup = next?.endsWith("-cleanup.json")
        ? decodeRecordedCleanup(yield* read(next))
        : Option.none();
      lines.push(
        yield* encodeEntry({
          time: createdAt,
          audioMs: durationMs,
          words: countWords(Object.values(stages).at(-1) ?? ""),
          model: modelId,
          kind,
          language,
          cleanupModel: Option.getOrNull(Option.map(cleanup, ({ model }) => model)),
          cleanupResult: null,
        }),
      );
    }
    yield* fs.makeDirectory(directory, { recursive: true });
    // Renamed into place, so an interrupted import leaves no log and runs again.
    const partial = `${file}.seed`;
    yield* fs.writeFileString(partial, lines.map((line) => `${line}\n`).join(""), { mode: 0o600 });
    yield* fs.rename(partial, file);
  });

  yield* lock.take(1);
  yield* seed().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not import kept dictations", cause)),
    Effect.ensuring(lock.release(1)),
    Effect.forkIn(scope),
  );

  // Writes run in the background so dictation never waits on the disk. Each fiber starts at once
  // to take its place on the lock, so reads and later updates stay in call order.
  const background = Effect.forkIn(scope, { startImmediately: true });

  const append = Effect.fn("DictationLog.append")(
    function* (entry: DictationLogEntry) {
      const line = yield* encodeEntry(entry);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(file, `${line}\n`, { flag: "a", mode: 0o600 });
    },
    lock.withPermit,
    Effect.catchCause((cause) => Effect.logWarning("Could not log a dictation", cause)),
    background,
    Effect.asVoid,
  );

  const readEntries = Effect.gen(function* () {
    const content = yield* fs.readFileString(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    // A later line for the same dictation replaces the earlier one.
    const entries = new Map<string, DictationLogEntry>();
    for (const line of content.split("\n")) {
      const entry = line ? decodeEntry(line) : Option.none();
      if (Option.isSome(entry)) entries.set(entry.value.time, entry.value);
    }
    return entries.values();
  }).pipe(lock.withPermit);

  const transcribed = Effect.fn("DictationLog.transcribed")(function* ({
    transcript,
    audioMs,
    ...transcription
  }: FinishedTranscription) {
    if (audioMs <= 0) return;
    const source = yield* DictationSource;
    const entry: DictationLogEntry = {
      time: DateTime.formatIso(yield* DateTime.now),
      audioMs: Math.round(audioMs),
      words: countWords(transcript),
      ...transcription,
      cleanupModel: null,
      cleanupResult: "skipped",
      ...(source ? { source } : {}),
    };
    if (transcript) {
      awaitingCleanup.delete(transcript);
      awaitingCleanup.set(transcript, entry);
      if (awaitingCleanup.size > MAX_AWAITING_CLEANUP)
        awaitingCleanup.delete(awaitingCleanup.keys().next().value!);
    }
    yield* append(entry);
  });

  const trackCleanup: DictationLogShape["trackCleanup"] = (transcript, model, cleanup) =>
    Effect.suspend(() => {
      const entry = awaitingCleanup.get(transcript);
      if (!entry) return cleanup;
      awaitingCleanup.delete(transcript);
      return cleanup.pipe(
        Effect.onExit((exit) => {
          const text = Exit.isSuccess(exit) ? exit.value.text : transcript;
          const cleanupResult = Exit.isSuccess(exit)
            ? text === transcript
              ? "kept raw"
              : "cleaned"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "skipped"
              : "failed";
          return model.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((cleanupModel) =>
              append({ ...entry, words: countWords(text), cleanupModel, cleanupResult }),
            ),
            background,
          );
        }),
      );
    });

  const usage = Effect.fn("DictationLog.usage")(
    function* (input: DictationUsageInput) {
      return { buckets: aggregateDictations(yield* readEntries, input) };
    },
    Effect.mapError((cause) => new DictationUsageError({ cause })),
  );

  return { transcribed, trackCleanup, usage } satisfies DictationLogShape;
});

export const layer = Layer.effect(DictationLog, make);
