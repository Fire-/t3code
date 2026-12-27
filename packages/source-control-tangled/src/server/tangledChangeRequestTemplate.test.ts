import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as TangledChangeRequestTemplate from "./tangledChangeRequestTemplate.ts";

const templateRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { git } = yield* SourceControlHost.SourceControlHost;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tangled-pr-template-" });
  const runGit = (args: ReadonlyArray<string>) =>
    git.execute({ operation: "tangledChangeRequestTemplate.test.git", cwd, args });
  yield* runGit(["init", "--initial-branch=main", "--template="]);
  yield* runGit(["config", "user.email", "test@example.com"]);
  yield* runGit(["config", "user.name", "Test User"]);

  return {
    runGit,
    writeTemplate: (relativePath: string, body: string) =>
      Effect.gen(function* () {
        const file = path.join(cwd, relativePath);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, body);
      }),
    commit: Effect.gen(function* () {
      yield* runGit(["add", "-A"]);
      yield* runGit(["commit", "--allow-empty", "-m", "Set pull request template"]);
    }),
    read: (treeish: string) => TangledChangeRequestTemplate.detect(cwd, treeish, git.execute),
  };
});

const testLayer = Layer.mergeAll(TestSourceControlHost.layerWithRealGit(), NodeServices.layer);

it.live("reads the Tangled template before the GitHub one committed to the target branch", () =>
  Effect.gen(function* () {
    const repo = yield* templateRepository;
    yield* repo.commit;
    yield* repo.runGit(["branch", "feature"]);
    yield* repo.writeTemplate(".tangled/pull_request_template.md", "## Expected on the PR");
    yield* repo.writeTemplate(".github/pull_request_template.md", "## For the GitHub mirror");
    yield* repo.commit;
    yield* repo.runGit(["checkout", "feature"]);
    yield* repo.writeTemplate(".tangled/pull_request_template.md", "## Working tree only");

    assert.deepStrictEqual(yield* repo.read("main"), Option.some("## Expected on the PR"));
    assert.deepStrictEqual(yield* repo.read("HEAD"), Option.none());
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
