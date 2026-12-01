import type { ThreadIdentity } from "@t3tools/provider-core/server/threadIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { findDroidSessionSettings } from "./sessionTranscripts.ts";

const escapePromptText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const identityPattern = /<thread_identity>(?:(?!<\/?thread_identity>)[\s\S])*<\/thread_identity>$/u;

export const identityBlock = (identity: ThreadIdentity | undefined) =>
  identity === undefined
    ? ""
    : `<thread_identity>Your name in this thread is ${escapePromptText(identity.name)}.${
        identity.note ? ` ${escapePromptText(identity.note)}` : ""
      }</thread_identity>`;

export const identityBlockIn = (append: unknown) =>
  typeof append === "string" ? (append.match(identityPattern)?.[0] ?? "") : "";

export const appendIdentity = (base: string, identity: string) =>
  identity === "" || base === "" ? base + identity : `${base}\n\n${identity}`;

const JsonObject = Schema.Record(Schema.String, Schema.Json);
const SettingsFile = Schema.fromJsonString(JsonObject, { space: 2 });
const decodeSettings = Schema.decodeUnknownEffect(SettingsFile);
const encodeSettings = Schema.encodeEffect(SettingsFile);
const isJsonRecord = Schema.is(JsonObject);
const isJsonObject = (value: unknown): value is Record<string, Schema.Json> =>
  !Array.isArray(value) && isJsonRecord(value);

const isCreatedSystemPrompt = (prompt: Record<string, Schema.Json>) =>
  Object.keys(prompt).length === 3 &&
  prompt["type"] === "preset" &&
  prompt["preset"] === "droid" &&
  prompt["append"] === "";

class DroidIdentitySettingsMissing extends Schema.TaggedError<DroidIdentitySettingsMissing>()(
  "DroidIdentitySettingsMissing",
  { sessionId: Schema.String },
) {
  override get message() {
    return `Droid session ${this.sessionId} has no settings file to update.`;
  }
}

class DroidIdentitySettingsInvalid extends Schema.TaggedError<DroidIdentitySettingsInvalid>()(
  "DroidIdentitySettingsInvalid",
  { sessionId: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `Droid session ${this.sessionId} has an unsupported settings file: ${this.detail}.`;
  }
}

const readSessionSettings = Effect.fn("Droid.readSessionSettings")(function* (
  home: string,
  sessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = yield* findDroidSessionSettings(home, sessionId);
  const previous =
    settingsPath === undefined
      ? undefined
      : yield* fs.readFileString(settingsPath).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.undefined,
          ),
        );
  if (settingsPath === undefined || previous === undefined) {
    return yield* new DroidIdentitySettingsMissing({ sessionId });
  }
  const settings = yield* decodeSettings(previous);
  if (Array.isArray(settings)) {
    return yield* new DroidIdentitySettingsInvalid({
      sessionId,
      detail: "settings root must be a JSON object",
    });
  }
  const systemPrompt = settings["systemPrompt"];
  if (systemPrompt !== undefined && !isJsonObject(systemPrompt)) {
    return yield* new DroidIdentitySettingsInvalid({
      sessionId,
      detail: "systemPrompt must be a JSON object",
    });
  }
  if (
    systemPrompt !== undefined &&
    systemPrompt["append"] !== undefined &&
    typeof systemPrompt["append"] !== "string"
  ) {
    return yield* new DroidIdentitySettingsInvalid({
      sessionId,
      detail: "systemPrompt.append must be a string",
    });
  }
  return { settingsPath, previous, settings };
});

/** Preflight check before closing a live process to apply an identity change. */
export const verifySessionIdentitySettings = (home: string, sessionId: string) =>
  readSessionSettings(home, sessionId).pipe(Effect.asVoid);

/** Droid ignores append changes over RPC and overwrites edits until the old process has exited. */
export const rewriteSessionIdentity = Effect.fn("Droid.rewriteSessionIdentity")(function* (
  home: string,
  sessionId: string,
  identity: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const loaded = yield* readSessionSettings(home, sessionId).pipe(
    Effect.catchTags({
      DroidIdentitySettingsMissing: (error) =>
        identity === "" ? Effect.undefined : Effect.fail(error),
    }),
  );
  if (loaded === undefined) return;
  const { settingsPath, previous, settings } = loaded;
  const existing = isJsonObject(settings["systemPrompt"]) ? settings["systemPrompt"] : undefined;
  const previousAppend = typeof existing?.["append"] === "string" ? existing["append"] : "";
  const previousIdentity = identityBlockIn(previousAppend);
  if (previousIdentity === identity) return;

  let append: string;
  if (previousIdentity === "") {
    append = appendIdentity(previousAppend, identity);
  } else {
    const prefix = previousAppend.slice(0, previousAppend.length - previousIdentity.length);
    if (identity !== "") {
      append = `${prefix}${identity}`;
    } else {
      append = prefix.endsWith("\n\n") ? prefix.slice(0, -2) : prefix;
    }
  }

  let nextSettings: Record<string, Schema.Json>;
  if (existing === undefined) {
    nextSettings = {
      ...settings,
      systemPrompt: { type: "preset", preset: "droid", append },
    };
  } else {
    const nextSystemPrompt: Record<string, Schema.Json> = { ...existing, append };
    if (identity === "" && isCreatedSystemPrompt(nextSystemPrompt)) {
      const rest: Record<string, Schema.Json> = { ...settings };
      delete rest["systemPrompt"];
      nextSettings = rest;
    } else {
      nextSettings = { ...settings, systemPrompt: nextSystemPrompt };
    }
  }

  const next = yield* encodeSettings(nextSettings);
  // Droid keeps session settings owner-only; temp files would otherwise get the umask default.
  const mode = (yield* fs.stat(settingsPath)).mode & 0o777;
  const replace = Effect.fnUntraced(function* (destination: string, contents: string) {
    const temp = yield* fs.makeTempFileScoped({
      directory: path.dirname(settingsPath),
      prefix: ".settings-identity-",
    });
    yield* fs.writeFileString(temp, contents);
    yield* fs.chmod(temp, mode);
    yield* fs.rename(temp, destination);
  });
  yield* replace(`${settingsPath}.bak-identity`, previous);
  yield* replace(settingsPath, `${next}\n`);
}, Effect.scoped);
