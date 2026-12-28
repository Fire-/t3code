import { assert, describe, it } from "@effect/vitest";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import authStatus from "./__fixtures__/auth-status.json" with { type: "json" };
import * as TangledCli from "./TangledCli.ts";
import { decodeTicketList } from "./tangledSchemas.ts";

const failed = (stderr: string, exitCode = 1, stdout = "") =>
  TestSourceControlHost.processOutput(stdout, {
    stderr,
    exitCode: ChildProcessSpawner.ExitCode(exitCode),
  });

const layer = (
  answer: (
    input: SourceControlProcessInput,
  ) => ReturnType<typeof TestSourceControlHost.processOutput>,
  calls: Array<SourceControlProcessInput> = [],
) =>
  TangledCli.layer.pipe(
    Layer.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) =>
            Effect.sync(() => {
              calls.push(input);
              return answer(input);
            }),
        },
      }),
    ),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );

const list = Effect.flatMap(TangledCli.TangledCli, (cli) =>
  cli.json(
    { operation: "list", cwd: "/repo", repository: "alice.tngl.sh/core", args: ["pull", "list"] },
    decodeTicketList,
  ),
);

describe("classifyTangledFailure", () => {
  it.each([
    ["Error: Creating the record: 429 Too Many Requests", "rate-limited"],
    ["Error: Not logged in; run `tangled auth login <handle>`", "unauthenticated"],
    ["Error: Only the owner and collaborators of a/b can change assignees", "forbidden"],
    ["Error: Creating the record: 403 Forbidden", "forbidden"],
    ["Error: #429 was not found in a/b", "not-found"],
    ["Error: org.tangled.repo.getRepo returned 404 Not Found\n{}", "not-found"],
    ["Error: a/b has no label `rate limits`", "not-found"],
    ["Error: Calling the appview: error sending request for url", "unreachable"],
    [
      "Error: At://did:plc:repo/org.tangled.track.ticket/12 was merged into main, but marking it as merged failed: 429 Too Many Requests. Mark it as merged by hand",
      "partial-write",
    ],
    [
      "Error: a/b/12 was written, but attesting it failed (401 Unauthorized) and the rollback failed too (session expired), so the unattested record is still on the knot",
      "partial-write",
    ],
    [
      "Error: the knot may have written the record before it failed, so it was not retried: 429 Too Many Requests",
      "unconfirmed-write",
    ],
    [
      "Error: Writing the record failed, so it was rolled back: 429 Too Many Requests",
      "rate-limited",
    ],
    ["Error: the session for alice.test is no longer valid, log in again", "unauthenticated"],
    [
      "Error: the saved session has been deleted; run `tangled auth login` again",
      "unauthenticated",
    ],
    ["Error: this call needs an account; log in first", "unauthenticated"],
    ["Error: org.tangled.repo.getRepo needs authentication: no token", "unauthenticated"],
    ["Warning: bob was not found\nError: The branches have conflicts", "failed"],
  ])("reads %s as %s", (stderr, reason) => {
    assert.strictEqual(TangledCli.classifyTangledFailure(stderr, 1).reason, reason);
  });

  it("reads the CLI's timeout exit code", () => {
    assert.strictEqual(
      TangledCli.classifyTangledFailure("Error: Merging", 8).reason,
      "unreachable",
    );
  });

  it("shows the CLI's own message without its heading or hints", () => {
    assert.strictEqual(
      TangledCli.classifyTangledFailure("Error: The branches have conflicts\nHint: rebase", 1)
        .detail,
      "The branches have conflicts",
    );
  });

  it.each([
    "`tangled.user` is set to bob.test but you are logged in as alice.test. Login again with bob.test",
    "you're logged in as alice.test, bob.test, but none of them is the default account; pass --user",
  ])("keeps the CLI's words when it asks for a choice of account: %s", (message) => {
    const failure = TangledCli.classifyTangledFailure(`Error: ${message}`, 1);
    assert.deepStrictEqual(failure, { reason: "unauthenticated", detail: message });
  });
});

describe("TangledCli", () => {
  it.effect("says what a write left undone, and shows its hint", () =>
    Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const input = { operation: "merge", cwd: "/repo", args: ["pull", "merge", "12"] };
      const merge = yield* Effect.flip(cli.run({ ...input, mode: "write" }));
      assert.strictEqual(merge.reason, "partial-write");
      assert.strictEqual(
        merge.detail,
        "It was merged into main, but marking it as merged failed: 429 Too Many Requests. Mark it as merged by hand. Hint: the code is on the target branch. Hint: run `tangled pull merge 12 --manual`",
      );
      const read = yield* Effect.flip(cli.run(input));
      assert.notInclude(read.detail, "Hint:");
    }).pipe(
      Effect.provide(
        layer(() =>
          failed(
            "Error: It was merged into main, but marking it as merged failed: 429 Too Many Requests. Mark it as merged by hand\nHint: the code is on the target branch\nHint: run `tangled pull merge 12 --manual`",
          ),
        ),
      ),
    ),
  );

  it.effect("names the repository and keeps the CLI headless", () => {
    const calls: Array<SourceControlProcessInput> = [];
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      yield* list;
      yield* cli.run({
        operation: "label",
        cwd: "/repo",
        repository: "alice.tngl.sh/core",
        mode: "write",
        args: ["issue", "label", "4"],
        operands: ["--odd"],
      });
      assert.strictEqual(
        calls[0]?.args.join(" "),
        "--color never --no-pager --repo alice.tngl.sh/core pull list --template json",
      );
      assert.strictEqual(calls[0]?.env?.TANGLED_INTERACTIVE, "never");
      assert.deepStrictEqual(calls[1]?.args.slice(-5), ["issue", "label", "4", "--", "--odd"]);
      assert.deepStrictEqual(
        calls.map((call) => call.concurrency?.limit),
        [2, 1],
      );
    }).pipe(Effect.provide(layer(() => TestSourceControlHost.processOutput("[]"), calls)));
  });

  it.effect("pauses background reads after a rate limit, but not a user's own action", () => {
    const calls: Array<SourceControlProcessInput> = [];
    return Effect.gen(function* () {
      const first = yield* Effect.flip(list);
      assert.strictEqual(first.reason, "rate-limited");
      const paused = yield* Effect.flip(list);
      assert.strictEqual(paused.reason, "rate-limited");
      assert.isDefined(paused.retryAt);
      assert.lengthOf(calls, 1);
      yield* list.pipe(
        Effect.provideService(SourceControlRateLimit.Interactive, true),
        Effect.flip,
      );
      assert.lengthOf(calls, 2);
    }).pipe(Effect.provide(layer(() => failed("Error: 429 Too Many Requests"), calls)));
  });

  it.effect("reads again while the appview is still looking an account up", () => {
    const calls: Array<SourceControlProcessInput> = [];
    const unsettled = failed(
      "Error: org.tangled.query.enrichResponse sent a response that could not be read: the blue.microcosm.identity.resolveMiniDoc payload of did:plc:bob from org.tangled.track.ticket:.repo has an unexpected shape",
    );
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const reading = yield* Effect.forkChild(list);
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* Fiber.join(reading), []);
      assert.lengthOf(calls, 4);
      yield* Effect.flip(
        cli.run({
          operation: "close",
          cwd: "/repo",
          mode: "write",
          args: ["issue", "close", "4"],
        }),
      );
      assert.lengthOf(calls, 5);
    }).pipe(
      Effect.provide(
        layer(
          (input) =>
            input.args.includes("close") || calls.length < 4
              ? unsettled
              : TestSourceControlHost.processOutput("[]"),
          calls,
        ),
      ),
    );
  });

  it.effect("reports a missing CLI and unreadable output with their causes", () =>
    Effect.gen(function* () {
      const unreadable = yield* Effect.flip(list).pipe(
        Effect.provide(layer(() => TestSourceControlHost.processOutput("{"))),
      );
      assert.strictEqual(unreadable.reason, "invalid-response");
      assert.isDefined(unreadable.cause);
      const missing = yield* Effect.flip(list).pipe(
        Effect.provide(
          TangledCli.layer.pipe(
            Layer.provide(
              TestSourceControlHost.layer({
                process: {
                  run: (input) =>
                    Effect.fail(
                      new VcsProcessSpawnError({
                        operation: input.operation,
                        command: input.command,
                        cwd: input.cwd,
                        cause: PlatformError.systemError({
                          _tag: "NotFound",
                          module: "ChildProcess",
                          method: "spawn",
                          description: "ENOENT",
                        }),
                      }),
                    ),
                },
              }),
            ),
            Layer.provide(SourceControlRateLimit.layer),
          ),
        ),
      );
      assert.strictEqual(missing.reason, "missing-tool");
      assert.isDefined(missing.cause);
    }),
  );

  it.effect("acts as the current login even when another has ended", () => {
    const calls: Array<SourceControlProcessInput> = [];
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const expected = { did: "did:plc:z72i7hdynmk6r22z27h6tvur", handle: "alice.tngl.sh" };
      assert.deepStrictEqual(yield* cli.viewer("/repo"), expected);
      assert.deepStrictEqual(yield* cli.viewer("/repo"), expected);
      assert.lengthOf(calls, 1);
    }).pipe(
      Effect.provide(
        layer(() => failed("Error: a session has ended", 1, JSON.stringify(authStatus)), calls),
      ),
    );
  });

  it.effect("asks for a login when signed out", () =>
    Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const error = yield* Effect.flip(cli.viewer("/repo"));
      assert.strictEqual(error.reason, "unauthenticated");
    }).pipe(
      Effect.provide(
        layer(() => failed("Error: Not logged in; run `tangled auth login <handle>`")),
      ),
    ),
  );
});
