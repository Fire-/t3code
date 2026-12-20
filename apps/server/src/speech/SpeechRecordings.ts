import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Kept audio is deleted after this long; the small transcript and cleanup records stay as a dataset. */
const SPEECH_AUDIO_RETENTION = Duration.days(14);

const SAMPLE_RATE = 16_000;
// Entry names start with a fixed-width UTC stamp, so names sort and compare by time.
const ENTRY_NAME =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}(?:\.wav|\.json|-cleanup\.json)$/;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

export interface SpeechRecordingDetails {
  readonly kind: "stream" | "batch";
  readonly modelId: string;
  readonly language: string;
  /** Each step's text in order, so a lost word can be traced to the step that dropped it. */
  readonly stages: Readonly<Record<string, string>>;
  readonly options: Readonly<Record<string, unknown>>;
}

export interface SpeechCleanupDetails {
  readonly transcript: string;
  readonly draft: string | null;
  /** The cleanup model's reply as returned, before T3 checks or adjusts it. */
  readonly output: string;
  readonly instructions: "default" | "custom";
  /** The prompt cleanup built, before the provider appends its reply format, so a kept cleanup can be replayed. */
  readonly prompt: string;
  readonly model: string;
}

/** Opt-in local archive of dictation audio and transcripts, for testing transcription. */
export class SpeechRecordings extends Context.Service<
  SpeechRecordings,
  {
    /** Whether recordings are kept right now. */
    readonly enabled: Effect.Effect<boolean>;
    readonly keepRecording: (
      audio: Float32Array,
      details: SpeechRecordingDetails,
    ) => Effect.Effect<void>;
    readonly keepCleanup: (details: SpeechCleanupDetails) => Effect.Effect<void>;
  }
>()("t3/speech/SpeechRecordings") {}

const entryStamp = (time: DateTime.DateTime) =>
  DateTime.formatIso(time).replaceAll(":", "-").replace(".", "-");

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const directory = path.join(config.stateDir, "speech", "recordings");
  let sequence = 0;

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.speechKeepRecordings),
    Effect.orElseSucceed(() => false),
  );

  const prune = Effect.fn("SpeechRecordings.prune")(function* (now: DateTime.DateTime) {
    const cutoff = entryStamp(DateTime.subtractDuration(now, SPEECH_AUDIO_RETENTION));
    const stale = (yield* fs.readDirectory(directory)).filter(
      (name) => ENTRY_NAME.test(name) && name.endsWith(".wav") && name < cutoff,
    );
    yield* Effect.forEach(stale, (name) => fs.remove(path.join(directory, name)), {
      discard: true,
    });
  });

  const write = Effect.fn("SpeechRecordings.write")(
    function* (
      details: Readonly<Record<string, unknown>>,
      suffix: ".json" | "-cleanup.json",
      audio?: Float32Array,
    ) {
      const now = yield* DateTime.now;
      sequence = (sequence + 1) % 0x1_0000_0000;
      const base = path.join(
        directory,
        `${entryStamp(now)}-${sequence.toString(16).padStart(8, "0")}`,
      );
      const json = yield* encodeJson({ createdAt: DateTime.formatIso(now), ...details });
      yield* fs.makeDirectory(directory, { recursive: true });
      if (audio) yield* fs.writeFile(`${base}.wav`, encodeSpeechWav(audio), { mode: 0o600 });
      yield* fs.writeFileString(`${base}${suffix}`, `${json}\n`, { mode: 0o600 });
      yield* prune(now);
    },
    Effect.catch((cause) => Effect.logWarning("Could not keep a speech recording", cause)),
  );

  return SpeechRecordings.of({
    enabled,
    keepRecording: Effect.fn("SpeechRecordings.keepRecording")(function* (audio, details) {
      if (audio.length === 0 || !(yield* enabled)) return;
      const durationMs = Math.round((audio.length / SAMPLE_RATE) * 1000);
      yield* write({ durationMs, ...details }, ".json", audio);
    }),
    keepCleanup: Effect.fn("SpeechRecordings.keepCleanup")(function* (details) {
      if (!(yield* enabled)) return;
      yield* write({ ...details }, "-cleanup.json");
    }),
  });
});

export const layer = Layer.effect(SpeechRecordings, make);
