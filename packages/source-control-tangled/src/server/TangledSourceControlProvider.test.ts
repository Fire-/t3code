import { assert, describe, it } from "@effect/vitest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { definition } from "../shared/definition.ts";
import authStatus from "./__fixtures__/auth-status.json" with { type: "json" };
import {
  answer,
  failed,
  fakeTangled,
  patches,
  patchesOf,
  timedOut,
} from "./__fixtures__/fakeTangled.ts";
import pullList from "./__fixtures__/pull-list.json" with { type: "json" };
import pullView from "./__fixtures__/pull-view.json" with { type: "json" };
import repoView from "./__fixtures__/repo-view.json" with { type: "json" };
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const REPOSITORY = "alice.test/core";
const HEAD = "ae47abd582bb137cfbd234ab33332e4064efc98d";

const context = {
  provider: { kind: definition.kind, name: "Tangled", baseUrl: "https://tangled.org" },
  remoteName: "origin",
  remoteUrl: `git@tangled.org:${REPOSITORY}`,
};
const at = { cwd: "/repo", context };

const files = FileSystem.layerNoop({
  readFileString: (path) =>
    path === "/tmp/body.md" ? Effect.succeed("The body\n") : Effect.die(path),
});

const withProvider = <A, E>(
  fake: ReturnType<typeof fakeTangled>,
  use: (provider: Effect.Success<typeof TangledSourceControlProvider.make>) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(TangledSourceControlProvider.make, use).pipe(
    Effect.provide(Layer.merge(fake.layer, files)),
  );

const auth = (input: { stdout?: unknown; stderr?: string; exitCode?: number }) =>
  TangledSourceControlProvider.parseTangledAuth({
    stdout: input.stdout === undefined ? "" : encodeJson(input.stdout),
    stderr: input.stderr ?? "",
    exitCode: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
  });

describe("discovery", () => {
  it("reads the signed-in account past another account's ended session", () => {
    const signedIn = auth({ stdout: authStatus, stderr: "Error: a session expired", exitCode: 1 });
    assert.strictEqual(signedIn.status, "authenticated");
    assert.deepStrictEqual(signedIn.account, Option.some("alice.tngl.sh"));
  });

  it.each([
    ["revoked", "unauthenticated"],
    ["deactivated", "unauthenticated"],
    ["unreachable", "unknown"],
  ])("reads a %s session as %s", (status, expected) => {
    const login = { ...authStatus[1]!, valid: false, status };
    assert.strictEqual(auth({ stdout: [login], exitCode: 1 }).status, expected);
  });

  it("tells a signed-out CLI from one that cannot answer", () => {
    assert.strictEqual(
      auth({ stderr: "Error: Not logged in; run `tangled auth login <handle>`", exitCode: 1 })
        .status,
      "unauthenticated",
    );
    assert.strictEqual(
      auth({ stderr: "Error: Opening the keyring", exitCode: 1 }).status,
      "unknown",
    );
  });
});

describe("TangledSourceControlProvider", () => {
  it.effect("reads a repository's clone URLs by its owner's handle", () => {
    const fake = fakeTangled({ "repo view": answer(repoView) });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* provider.getRepositoryCloneUrls({
            cwd: "/repo",
            repository: "https://tangled.org/did:plc:alice/core",
          }),
          {
            nameWithOwner: REPOSITORY,
            url: `https://tangled.org/${REPOSITORY}`,
            sshUrl: `git@tangled.org:${REPOSITORY}`,
          },
        );
        assert.strictEqual(yield* provider.getDefaultBranch(at), "main");
        assert.deepStrictEqual(
          fake.calls.map((call) => call.repository),
          ["did:plc:alice/core", REPOSITORY],
        );
      }),
    );
  });

  it.effect("says which repository was not found, and reads no other host's", () => {
    const fake = fakeTangled({ "repo view": failed("Error: `alice.test/gone` was not found") });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const missing = yield* provider
          .getRepositoryCloneUrls({ cwd: "/repo", repository: "alice.test/gone" })
          .pipe(Effect.flip);
        assert.strictEqual(missing.reason, "not-found");
        assert.include(
          (missing.cause as { readonly userFacingDetail?: string }).userFacingDetail,
          "alice.test/gone",
        );
        yield* provider
          .getRepositoryCloneUrls({ cwd: "/repo", repository: "https://github.com/a/b" })
          .pipe(Effect.flip);
        assert.lengthOf(fake.calls, 1);
      }),
    );
  });

  it.effect("creates a repository only under the signed-in account", () => {
    const fake = fakeTangled({
      "auth status": answer(authStatus),
      "repo create": answer({ did: "did:plc:new", name: "tools", private: true, url: null }),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const input = { cwd: "/repo", visibility: "private" as const };
        const created = yield* provider.createRepository({
          ...input,
          repository: "alice.tngl.sh/tools",
        });
        assert.strictEqual(created.sshUrl, "git@tangled.org:alice.tngl.sh/tools");
        const refused = yield* provider
          .createRepository({ ...input, repository: "someone.test/tools" })
          .pipe(Effect.flip);
        assert.include(refused.detail, "alice.tngl.sh/tools");
        assert.deepStrictEqual(
          fake.calls.map((call) => call.line).filter((line) => line.startsWith("repo")),
          ["repo create --visibility private --template json -- tools"],
        );
      }),
    );
  });

  it.effect("opens a pull request with its body on stdin", () => {
    const fake = fakeTangled({
      "pull create": answer({ uri: "at://did:plc:repo/org.tangled.track.ticket/13", url: null }),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const created = yield* provider.createChangeRequest({
          ...at,
          baseRefName: "main",
          headSelector: "alice.test:retry",
          title: "-x is retried",
          bodyFile: "/tmp/body.md",
        });
        assert.strictEqual(created?.number, 13);
        assert.strictEqual(created?.url, `https://tangled.org/${REPOSITORY}/pulls/13`);
        assert.deepStrictEqual(fake.calls, [
          {
            line: "pull create --from retry --to main --title=-x is retried --body - --template json",
            repository: REPOSITORY,
            stdin: "The body\n",
          },
        ]);
      }),
    );
  });

  it.effect("refuses a fork's branch, but knows one owner by its handle and its DID", () => {
    const fake = fakeTangled({
      "repo view": (input) =>
        answer(
          input.args.includes("bob.test/core") ? { ...repoView, did: "did:plc:fork" } : repoView,
        )(input),
      "pull create": answer({ uri: "at://did:plc:repo/org.tangled.track.ticket/13" }),
    });
    const input = { ...at, baseRefName: "main", title: "Retry", bodyFile: "/tmp/body.md" };
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const refused = yield* provider
          .createChangeRequest({ ...input, headSelector: "bob.test:retry" })
          .pipe(Effect.flip);
        assert.include(refused.detail, "from a fork");
        yield* provider.createChangeRequest({
          ...input,
          headSelector: "retry",
          source: { owner: "did:plc:alice", refName: "retry" },
        });
        assert.lengthOf(
          fake.calls.filter((call) => call.line.startsWith("pull create")),
          1,
        );
      }),
    );
  });

  it.effect("finds a branch's pull requests, reading each head once", () => {
    const fake = fakeTangled({
      "pull list": answer(pullList),
      "repo view": answer({ ...repoView, did: "did:plc:fork", ownerHandle: "bob.test" }),
      [patchesOf(12)]: patches("retry", { fork: "did:plc:fork" }),
      [patchesOf(11)]: patches("retry"),
      [patchesOf(9)]: patches("rewrite"),
      [patchesOf("3mzpull222222")]: patches("retry"),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const list = (headSelector: string, state: "all" | "merged") =>
          provider.listChangeRequests({ ...at, headSelector, state, limit: 20 });
        const all = yield* list("retry", "all");
        assert.deepStrictEqual(
          all.map((change) => [
            change.number,
            change.state,
            change.headRepositoryNameWithOwner,
            change.isCrossRepository,
          ]),
          [
            [12, "open", "bob.test/core", true],
            [11, "merged", REPOSITORY, false],
          ],
        );
        assert.deepStrictEqual(
          (yield* list("bob.test:retry", "all")).map((change) => change.number),
          [12],
        );
        assert.deepStrictEqual(
          (yield* list("retry", "merged")).map((change) => change.number),
          [11],
        );
        assert.include(
          fake.calls.findLast((call) => call.line.startsWith("pull list"))?.line,
          "--state closed",
        );
        assert.lengthOf(
          fake.calls.filter((call) => call.line.startsWith(patchesOf(9))),
          1,
        );
      }),
    );
  });

  it.effect("does not take a branch for free when its pull requests could not be read", () => {
    const fake = fakeTangled({
      "pull list": answer(pullList),
      "util api": failed("Error: calling listPatches: error sending request for url"),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const error = yield* provider
          .listChangeRequests({ ...at, headSelector: "retry", state: "open" })
          .pipe(Effect.flip);
        assert.strictEqual(error.reason, "unreachable");
      }),
    );
  });

  it.effect("names no fork of a pull request from another branch", () => {
    const fake = fakeTangled({
      "pull list": answer(pullList),
      "util api": patches("other", { fork: "did:plc:fork" }),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* provider.listChangeRequests({ ...at, headSelector: "retry", state: "open" }),
          [],
        );
        assert.isFalse(fake.calls.some((call) => call.line.startsWith("repo view")));
      }),
    );
  });

  it.effect("finds a branch past an unreadable row, but does not call it free", () => {
    const fake = fakeTangled({
      "pull list": answer(pullList),
      "util api": patches("other"),
      [patchesOf(11)]: patches("retry"),
      [patchesOf(9)]: failed("Error: the knot answered 500"),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const find = (headSelector: string) =>
          provider.listChangeRequests({ ...at, headSelector, state: "all" });
        assert.deepStrictEqual(
          (yield* find("retry")).map((change) => change.number),
          [11],
        );
        const error = yield* Effect.flip(find("free"));
        assert.include(error.detail, "Could not tell whether `free` has a pull request");
        assert.include(error.detail, "the knot answered 500");
      }),
    );
  });

  it.effect.each(["429 Too Many Requests", "this call needs an account; log in first"])(
    "stops a branch search at once on %s",
    (message) => {
      const fake = fakeTangled({
        "pull list": answer(pullList),
        "util api": patches("retry"),
        [patchesOf(9)]: failed(`Error: ${message}`),
      });
      return withProvider(fake, (provider) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            provider.listChangeRequests({ ...at, headSelector: "retry", state: "all" }),
          );
          assert.include(["rate-limited", "unauthenticated"], error.reason);
        }),
      );
    },
  );

  const opening = { ...at, baseRefName: "main", title: "Retry", bodyFile: "/tmp/body.md" };
  const creates = (fake: ReturnType<typeof fakeTangled>) =>
    fake.calls.filter((call) => call.line.startsWith("pull create"));
  const unseen = failed(
    "Error: Comparing the branches: 404 Not Found: RevisionNotFound\nHint: the appview hasn't seen ae47abd yet; try again in a moment",
  );

  it.effect("waits for the appview to see a commit that was just pushed", () => {
    let tries = 0;
    const fake = fakeTangled({
      "pull create": (input) => {
        tries += 1;
        return tries < 3
          ? unseen(input)
          : answer({ uri: "at://did:plc:repo/org.tangled.track.ticket/13" })(input);
      },
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const creating = yield* Effect.forkChild(
          provider.createChangeRequest({ ...opening, headSelector: "retry" }),
        );
        yield* TestClock.adjust("1 minute");
        assert.strictEqual((yield* Fiber.join(creating))?.number, 13);
        assert.lengthOf(creates(fake), 3);
      }),
    );
  });

  it.effect("shows the hint when the appview never sees the commit", () => {
    const fake = fakeTangled({ "pull create": unseen });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const creating = yield* Effect.forkChild(
          Effect.flip(provider.createChangeRequest({ ...opening, headSelector: "retry" })),
        );
        yield* TestClock.adjust("1 minute");
        const error = yield* Fiber.join(creating);
        assert.isUndefined(error.reason);
        assert.include(error.detail, "try again in a moment");
        assert.lengthOf(creates(fake), 4);
      }),
    );
  });

  it.effect.each([
    ["a timeout", timedOut],
    [
      "an unsure knot",
      failed(
        "Error: the knot may have written the record before it failed, so it was not retried: 502 Bad Gateway",
      ),
    ],
  ] as const)("looks for the pull request after %s, and never opens a second", ([, stopped]) => {
    let timeoutMs: number | undefined;
    const fake = fakeTangled({
      "pull create": (input) => {
        timeoutMs = input.timeoutMs;
        return stopped(input);
      },
      "pull list": answer(pullList),
      "util api": patches("other"),
      [patchesOf(12)]: patches("retry"),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        const create = (headSelector: string) =>
          provider.createChangeRequest({ ...opening, headSelector });
        assert.strictEqual((yield* create("retry"))?.number, 12);
        assert.isAbove(timeoutMs ?? 0, 30_000);
        const creating = yield* Effect.forkChild(Effect.flip(create("absent")));
        yield* TestClock.adjust("1 minute");
        assert.match(
          (yield* Fiber.join(creating)).detail,
          /may already be done|may have written the record/u,
        );
        assert.lengthOf(creates(fake), 2);
      }),
    );
  });

  it.effect("resolves a remote that names its repository by DID", () => {
    const fake = fakeTangled({
      "repo view": answer(repoView),
      "pull list": answer([]),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        for (const remoteUrl of [
          "git@tangled.org:did:plc:repo",
          "https://knot.example.com/did:plc:repo",
        ]) {
          yield* provider.listChangeRequests({
            cwd: "/repo",
            context: { ...context, remoteUrl },
            headSelector: "retry",
            state: "open",
          });
        }
        assert.deepStrictEqual(
          fake.calls.map((call) => [call.line.split(" --")[0], call.repository]),
          [
            ["repo view", "did:plc:repo"],
            ["pull list", REPOSITORY],
            ["pull list", REPOSITORY],
          ],
        );
      }),
    );
  });

  it.effect("reads a pull request by number or URL, and refuses an issue", () => {
    const { targetBranch: _targetBranch, ...issue } = pullView.value;
    const fake = fakeTangled({
      "pull view 12": answer(pullView),
      "pull view 7": answer({
        ...pullView,
        uri: "at://did:plc:repo/org.tangled.track.ticket/7",
        value: issue,
      }),
      "util api": patches("retry"),
    });
    return withProvider(fake, (provider) =>
      Effect.gen(function* () {
        for (const reference of ["#12", `https://tangled.sh/@${REPOSITORY}/pulls/12`]) {
          const change = yield* provider.getChangeRequest({ ...at, reference });
          assert.strictEqual(change.headRefName, "retry");
          assert.strictEqual(change.headSha, HEAD);
        }
        const error = yield* provider.getChangeRequest({ ...at, reference: "7" }).pipe(Effect.flip);
        assert.strictEqual(error.reason, "not-found");
      }),
    );
  });
});

describe("checkoutChangeRequest", () => {
  const checkout = (
    answers: Parameters<typeof fakeTangled>[0],
    options: {
      readonly force?: boolean;
      readonly branches?: ReadonlyArray<string>;
      readonly remoteUrl?: string;
    } = {},
  ) => {
    const git: Array<string> = [];
    const log = (entry: string) =>
      Effect.sync(() => {
        git.push(entry);
      });
    const fake = fakeTangled(
      { "pull view": answer(pullView), ...answers },
      {
        git: {
          ensureRemote: ({ url }) => log(`remote ${url}`).pipe(Effect.as("tangled")),
          listLocalBranchNames: () => Effect.succeed([...(options.branches ?? [])]),
          fetchRemoteBranch: ({ remoteName, remoteBranch, localBranch }) =>
            log(`fetch ${remoteName} ${remoteBranch}:${localBranch}`),
          fetchRemoteTrackingBranch: ({ remoteName, remoteBranch }) =>
            log(`fetch ${remoteName} ${remoteBranch}`),
          execute: ({ args }) =>
            log(args.join(" ")).pipe(
              Effect.as({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
            ),
          setBranchUpstream: ({ branch, remoteName, remoteBranch }) =>
            log(`upstream ${branch} ${remoteName}/${remoteBranch}`),
          switchRef: ({ refName }) => log(`switch ${refName}`).pipe(Effect.as({ refName })),
        },
      },
    );
    return withProvider(fake, (provider) =>
      provider.checkoutChangeRequest({
        ...at,
        context: { ...context, remoteUrl: options.remoteUrl ?? context.remoteUrl },
        reference: "12",
        ...(options.force === undefined ? {} : { force: options.force }),
      }),
    ).pipe(Effect.as(git));
  };

  it.effect("checks out a branch of the repository from its own remote", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* checkout({ "util api": patches("retry") }), [
        "fetch origin retry:retry",
        "upstream retry origin/retry",
        "switch retry",
      ]);
      assert.deepStrictEqual(
        yield* checkout({ "util api": patches("retry") }, { force: true, branches: ["retry"] }),
        [
          "fetch origin retry",
          "checkout --no-track -B retry refs/remotes/origin/retry --",
          "upstream retry origin/retry",
          "switch retry",
        ],
      );
    }),
  );

  it.effect("uses the checkout's own remote when it names the repository by DID", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* checkout(
          { "util api": patches("retry"), "repo view": answer(repoView) },
          { remoteUrl: "git@tangled.org:did:plc:repo" },
        ),
        ["fetch origin retry:retry", "upstream retry origin/retry", "switch retry"],
      );
    }),
  );

  it.effect("checks out a fork under the pull request's own branch name", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* checkout({
          "util api": patches("main", { fork: "did:plc:fork" }),
          "repo view": answer({ ...repoView, did: "did:plc:fork", ownerHandle: "bob.test" }),
        }),
        [
          "remote git@tangled.org:bob.test/core",
          "fetch tangled main:pr-12/main",
          "upstream pr-12/main tangled/main",
          "switch pr-12/main",
        ],
      );
    }),
  );

  it.effect("explains a pull request that has no branch", () =>
    Effect.gen(function* () {
      const error = yield* checkout({ "util api": patches(null) }).pipe(Effect.flip);
      assert.include(error.detail, "made from a patch");
    }),
  );
});
