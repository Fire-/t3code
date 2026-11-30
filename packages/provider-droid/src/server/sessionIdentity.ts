import type { ThreadIdentity } from "@t3tools/provider-core/server/threadIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { findDroidSessionTranscript } from "./sessionTranscripts.ts";

const escapePromptText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const identityPattern = /<thread_identity>[\s\S]*?<\/thread_identity>/u;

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
const isJsonObject = Schema.is(JsonObject);

class DroidIdentitySettingsMissing extends Schema.TaggedError<DroidIdentitySettingsMissing>()(
  "DroidIdentitySettingsMissing",
  { sessionId: Schema.String },
) {
  override get message() {
    return `Droid session ${this.sessionId} has no settings file to update.`;
  }
}

/** Droid ignores append changes over RPC and overwrites edits until the old process has exited. */
export const rewriteSessionIdentity = Effect.fn("Droid.rewriteSessionIdentity")(function* (
  home: string,
  sessionId: string,
  basePrompt: { readonly type: "preset"; readonly preset: "droid"; readonly append: string },
  identity: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transcript = yield* findDroidSessionTranscript(home, sessionId);
  const settingsPath = transcript?.replace(/\.jsonl$/u, ".settings.json");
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
    if (identity !== "") return yield* new DroidIdentitySettingsMissing({ sessionId });
    return;
  }
  const settings = yield* decodeSettings(previous).pipe(
    Effect.catchIf(
      () => identity === "",
      () => Effect.undefined,
    ),
  );
  if (settings === undefined) return;
  const existing = isJsonObject(settings["systemPrompt"]) ? settings["systemPrompt"] : {};
  const previousAppend = existing["append"];
  const previousIdentity = identityBlockIn(previousAppend);
  if (previousIdentity === identity) return;
  let append: string;
  if (typeof previousAppend !== "string" || previousIdentity === "") {
    append = appendIdentity(
      typeof previousAppend === "string" ? previousAppend : basePrompt.append,
      identity,
    );
  } else if (identity !== "") {
    append = previousAppend.replace(previousIdentity, () => identity);
  } else {
    const separated = `\n\n${previousIdentity}`;
    append = previousAppend.replace(
      previousAppend.includes(separated) ? separated : previousIdentity,
      "",
    );
  }
  const next = yield* encodeSettings({
    ...settings,
    systemPrompt: { ...existing, ...basePrompt, append },
  });
  const replace = Effect.fnUntraced(function* (destination: string, contents: string) {
    const temp = yield* fs.makeTempFileScoped({
      directory: path.dirname(settingsPath),
      prefix: ".settings-identity-",
    });
    yield* fs.writeFileString(temp, contents);
    yield* fs.rename(temp, destination);
  });
  yield* replace(`${settingsPath}.bak-identity`, previous);
  yield* replace(settingsPath, `${next}\n`);
}, Effect.scoped);
