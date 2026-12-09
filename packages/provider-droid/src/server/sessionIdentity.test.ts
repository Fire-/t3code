import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  identityBlock,
  identityBlockIn,
  rewriteSessionIdentity,
  verifySessionIdentitySettings,
} from "./sessionIdentity.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const alpha = identityBlock({ name: "Lark", note: "Named together." });
const beta = identityBlock({ name: "Wren" });

describe("identityBlockIn", () => {
  it("matches only a trailing thread_identity block", () => {
    assert.strictEqual(
      identityBlockIn("Keep <thread_identity>example</thread_identity> in mind."),
      "",
    );
    assert.strictEqual(
      identityBlockIn(`Keep <thread_identity>example</thread_identity> in mind.\n\n${alpha}`),
      alpha,
    );
    assert.strictEqual(identityBlockIn(`Repeat ${alpha} in prose.\n\n${alpha}`), alpha);
    const multiline = identityBlock({ name: "Lark", note: "Line one\n\tLine two" });
    assert.strictEqual(identityBlockIn(`base\n\n${multiline}`), multiline);
    assert.strictEqual(identityBlockIn(undefined), "");
  });
});

describe("rewriteSessionIdentity", () => {
  it.effect("replaces and clears only the trailing block when identical text appears earlier", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-id-" });
      const sessions = path.join(home, ".factory", "sessions");
      yield* fs.makeDirectory(sessions, { recursive: true });
      const settingsPath = path.join(sessions, "s-1.settings.json");
      const baseAppend = `Example ${alpha} in prose.`;
      yield* fs.writeFileString(
        settingsPath,
        `${JSON.stringify({ systemPrompt: { type: "custom", preset: "mine", append: baseAppend } })}\n`,
      );

      yield* rewriteSessionIdentity(home, "s-1", alpha);
      assert.deepStrictEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        systemPrompt: { type: "custom", preset: "mine", append: `${baseAppend}\n\n${alpha}` },
      });

      yield* rewriteSessionIdentity(home, "s-1", beta);
      assert.deepStrictEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        systemPrompt: { type: "custom", preset: "mine", append: `${baseAppend}\n\n${beta}` },
      });

      yield* rewriteSessionIdentity(home, "s-1", "");
      assert.deepStrictEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        systemPrompt: { type: "custom", preset: "mine", append: baseAppend },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the settings file's permissions on the rewrite and its backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-id-" });
      const sessions = path.join(home, ".factory", "sessions");
      yield* fs.makeDirectory(sessions, { recursive: true });
      const settingsPath = path.join(sessions, "s-3.settings.json");
      yield* fs.writeFileString(settingsPath, `${JSON.stringify({ model: "m" })}\n`);
      yield* fs.chmod(settingsPath, 0o600);

      yield* rewriteSessionIdentity(home, "s-3", alpha);
      assert.strictEqual((yield* fs.stat(settingsPath)).mode & 0o777, 0o600);
      assert.strictEqual((yield* fs.stat(`${settingsPath}.bak-identity`)).mode & 0o777, 0o600);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps systemPrompt when extra keys remain after clearing an empty append", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-id-" });
      const sessions = path.join(home, ".factory", "sessions");
      yield* fs.makeDirectory(sessions, { recursive: true });
      const settingsPath = path.join(sessions, "s-2.settings.json");
      yield* fs.writeFileString(
        settingsPath,
        `${JSON.stringify({ systemPrompt: { type: "preset", preset: "droid", keep: true } })}\n`,
      );

      yield* rewriteSessionIdentity(home, "s-2", alpha);
      assert.deepStrictEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        systemPrompt: { type: "preset", preset: "droid", keep: true, append: alpha },
      });

      yield* rewriteSessionIdentity(home, "s-2", "");
      assert.deepStrictEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        systemPrompt: { type: "preset", preset: "droid", keep: true, append: "" },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects non-object JSON roots and non-object systemPrompt values without rewriting",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-id-" });
        const sessions = path.join(home, ".factory", "sessions");
        yield* fs.makeDirectory(sessions, { recursive: true });

        const arrayPath = path.join(sessions, "arr.settings.json");
        yield* fs.writeFileString(arrayPath, "[]\n");
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(verifySessionIdentitySettings(home, "arr"))),
        );
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(rewriteSessionIdentity(home, "arr", alpha))),
        );
        assert.strictEqual(yield* fs.readFileString(arrayPath), "[]\n");

        const stringPromptPath = path.join(sessions, "str.settings.json");
        const rawStringPrompt = '{"systemPrompt":"raw string prompt"}\n';
        yield* fs.writeFileString(stringPromptPath, rawStringPrompt);
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(verifySessionIdentitySettings(home, "str"))),
        );
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(rewriteSessionIdentity(home, "str", alpha))),
        );
        assert.strictEqual(yield* fs.readFileString(stringPromptPath), rawStringPrompt);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
