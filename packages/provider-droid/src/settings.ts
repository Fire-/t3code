/**
 * Shared by the server driver and the client settings form, so it holds only
 * browser-safe schema code.
 */
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DroidSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("droid").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Droid CLI binary.",
        providerSettingsForm: { placeholder: "droid", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    /** The user's Private choice per custom model slug; a model without one uses its default. */
    privateModels: Schema.Record(Schema.String, Schema.Boolean).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    hideBuiltInSubagents: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Hide built-in subagents",
        description:
          "Turn off Droid's Task, TaskOutput and TaskStop tools so agents delegate through T3 Code, where each subagent gets its own thread.",
        providerSettingsForm: { control: "switch", clearWhenEmpty: "omit" },
      }),
    ),
  },
  {
    order: ["binaryPath", "hideBuiltInSubagents"],
  },
);
export type DroidSettings = typeof DroidSettings.Type;
