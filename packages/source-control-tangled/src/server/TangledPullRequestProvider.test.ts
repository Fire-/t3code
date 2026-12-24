import { assert, describe, it } from "@effect/vitest";
import type { PullRequestAction } from "@t3tools/contracts/pullRequest";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { answer, failed, fakeTangled, patches, patchesOf } from "./__fixtures__/fakeTangled.ts";
import issueList from "./__fixtures__/issue-list.json" with { type: "json" };
import issueView from "./__fixtures__/issue-view.json" with { type: "json" };
import labelList from "./__fixtures__/label-list.json" with { type: "json" };
import pipelineList from "./__fixtures__/pipeline-list.json" with { type: "json" };
import pipelineLogs from "./__fixtures__/pipeline-logs.json" with { type: "json" };
import pullList from "./__fixtures__/pull-list.json" with { type: "json" };
import pullView from "./__fixtures__/pull-view.json" with { type: "json" };
import { MINI_DOC_TYPE, REACTIONS_SOURCE, REACTIONS_TYPE } from "./tangledMappers.ts";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";

const SHA = "ae47abd582bb137cfbd234ab33332e4064efc98d";
const TICKET = "at://did:plc:repo/org.tangled.track.ticket/12";
const PINNED = "at://did:plc:repo/org.tangled.feed.comment/3mzpinned2222";
const MINE = "at://did:plc:repo/org.tangled.feed.reaction/3mzreaction22";
const ENRICH = "util api org.tangled.query.enrichResponse";
const repo = { cwd: "/repo", repository: "alice.test/core", host: "tangled.org" };
const pull = { ...repo, number: 12 };
const list = {
  ...repo,
  state: "open",
  involvement: "all",
  viewer: "alice.test",
  limit: 30,
} as const;

const rocket = {
  [REACTIONS_SOURCE]: {
    [REACTIONS_TYPE]: {
      reactions: [
        {
          reaction: "🚀",
          count: 2,
          reactors: ["did:plc:alice", "did:plc:bob"],
          viewer: { uri: MINE },
        },
      ],
    },
  },
};
const handle = (name: string) => ({
  "org.tangled.feed.comment:.repo": { [MINI_DOC_TYPE]: { handle: name } },
});

const answers = {
  "auth status": answer([
    { current: true, handle: "alice.test", did: "did:plc:alice", valid: true, status: "valid" },
  ]),
  "pull list": answer(pullList),
  "pull view 12": answer(pullView),
  "issue list": answer(issueList),
  "label list --limit 1000 ": answer(labelList),
  "pipeline list": answer(pipelineList),
  "util api org.tangled.temp.review.listPatches": patches("retry-knots"),
  [`${ENRICH} --method post --field xrpc=org.tangled.track.getTicketView`]: answer({
    output: {},
    data: { [TICKET]: rocket, "did:plc:bob": handle("bob.test") },
  }),
  [`${ENRICH} --method post --field xrpc=org.tangled.feed.listComments`]: answer({
    output: { items: [{ uri: PINNED }] },
    data: { [PINNED]: rocket, "did:plc:carol": handle("carol.test") },
  }),
};

const unenriched = Object.fromEntries(
  Object.keys(answers)
    .filter((line) => line.startsWith(ENRICH))
    .map((line) => [line, failed("Error: the appview answered 500")]),
);

type Answers = Parameters<typeof fakeTangled>[0];

const using = <A, E>(
  overrides: Answers,
  use: (
    provider: PullRequestProviderApi,
    calls: ReturnType<typeof fakeTangled>["calls"],
  ) => Effect.Effect<A, E>,
) => {
  const fake = fakeTangled({ ...answers, ...overrides });
  return TangledPullRequestProvider.make.pipe(
    Effect.flatMap((provider) => use(provider, fake.calls)),
    Effect.provide(fake.layer),
  );
};

const lines = (calls: ReturnType<typeof fakeTangled>["calls"], start: string) =>
  calls.filter(({ line }) => line.startsWith(start)).map(({ line }) => line);

describe("listing", () => {
  it.effect("names each branch, and keeps a row whose branch cannot be read", () =>
    using(
      {
        "pull list": answer([
          pullList[0],
          { ...pullList[0], uri: "at://did:plc:repo/org.tangled.track.ticket/8" },
        ]),
        [patchesOf(8)]: failed("Error: the knot answered 500"),
      },
      (provider, calls) =>
        Effect.gen(function* () {
          const page = yield* provider.listChangeRequests(list);
          assert.deepStrictEqual(
            page.items.map((item) => [item.number, item.headBranch, item.labels[0]?.name]),
            [
              [12, "retry-knots", "Bug"],
              [8, "pulls/8", "Bug"],
            ],
          );
          assert.isFalse(page.truncated);
          assert.deepStrictEqual(lines(calls, "pull list"), [
            "pull list --state open --limit 31 --order newest --template json",
          ]);
          yield* provider.listChangeRequests(list);
          assert.lengthOf(lines(calls, patchesOf(12)), 1);
        }),
    ),
  );

  it.effect("reads a closed pull request's branch again, since it can be reopened", () =>
    using({}, (provider, calls) =>
      Effect.gen(function* () {
        yield* provider.listChangeRequests({ ...list, state: "all" });
        yield* TestClock.adjust("10 minutes");
        yield* provider.listChangeRequests({ ...list, state: "all" });
        assert.lengthOf(lines(calls, patchesOf(9)), 2);
        assert.lengthOf(lines(calls, patchesOf(11)), 1);
      }),
    ),
  );

  it.effect("finds merged pull requests among the closed ones", () =>
    using({}, (provider, calls) =>
      Effect.gen(function* () {
        const merged = yield* provider.listChangeRequests({ ...list, state: "merged" });
        assert.deepStrictEqual(
          merged.items.map((item) => [item.number, item.state]),
          [[11, "merged"]],
        );
        assert.include(lines(calls, "pull list")[0], "--state closed --limit 1000 ");
        const closed = yield* provider.listChangeRequests({ ...list, state: "closed" });
        assert.deepStrictEqual(
          closed.items.map((item) => item.number),
          [9],
        );
      }),
    ),
  );

  it.effect("matches author, text and labels itself, since Tangled only filters by state", () =>
    using({}, (provider, calls) =>
      Effect.gen(function* () {
        const numbers = (narrow: object) =>
          provider
            .listChangeRequests({ ...list, state: "all", ...narrow })
            .pipe(Effect.map(({ items }) => items.map((item) => item.number)));
        assert.deepStrictEqual(yield* numbers({ involvement: "authored" }), [11]);
        assert.deepStrictEqual(yield* numbers({ filters: { author: "me" } }), [11]);
        assert.deepStrictEqual(yield* numbers({ filters: { author: "did:plc:carol" } }), [9]);
        assert.deepStrictEqual(yield* numbers({ query: "KNOT retry" }), [12]);
        assert.deepStrictEqual(yield* numbers({ query: "#9" }), [9]);
        assert.deepStrictEqual(yield* numbers({ filters: { labels: [["bug", "x"]] } }), [12]);
        assert.deepStrictEqual(yield* numbers({ filters: { excludedLabels: ["bug"] } }), [11, 9]);
        assert.deepStrictEqual(yield* numbers({ involvement: "reviewing" }), []);
        assert.isFalse(calls.some(({ line }) => line.includes("--author")));
      }),
    ),
  );

  it.effect("carries on past the last row delivered", () =>
    using({}, (provider) =>
      Effect.gen(function* () {
        const read = (resumeAfter?: string) =>
          provider.listChangeRequests({
            ...list,
            state: "all",
            limit: 1,
            ...(resumeAfter === undefined
              ? {}
              : {
                  cursor: { updatedBefore: "2026-11-24T09:00:00.000Z", delivered: 1, resumeAfter },
                }),
          });
        const seen: Array<number | undefined> = [];
        let page = yield* read();
        seen.push(page.items[0]?.number);
        while (page.continues && page.truncated) {
          page = yield* read(page.resumeAfter);
          seen.push(page.items[0]?.number);
        }
        assert.deepStrictEqual(seen, [12, 11, 9]);
      }),
    ),
  );

  it.effect("says why a repository it cannot find may be missing", () =>
    using({ "pull list": failed("Error: alice.test/core was not found") }, (provider) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(provider.listChangeRequests(list));
        assert.strictEqual(error.reason, "not-found");
        assert.strictEqual(error.accessHint, "T3 Code reads public Tangled repositories only.");
      }),
    ),
  );
});

describe("one pull request", () => {
  it.effect("reads its details, diff size and checks at the full head commit", () =>
    using({}, (provider, calls) =>
      Effect.gen(function* () {
        const detail = yield* provider.getChangeRequest(pull);
        assert.containsSubset(detail, {
          number: 12,
          body: "Fixes #7.",
          headSha: SHA,
          headBranch: "retry-knots",
          additions: 3,
          deletions: 2,
          changedFiles: 2,
          workflowApprovalsRequired: 1,
          viewerPermissions: {
            actions: ["merge", "close", "reopen", "approve-workflows"],
            comment: true,
          },
        });
        assert.deepStrictEqual(
          detail.checks.map((check) => [check.name, check.status]),
          [
            ["Lint", "failure"],
            ["build.yml", "pending"],
            ["deploy.yml", "action-required"],
          ],
        );
        assert.include(lines(calls, "pipeline list")[0], `--revision ${SHA} `);
      }),
    ),
  );

  it.effect("opens a pull request whose diff is missing, and logs that its size is unknown", () => {
    const { diff: _diff, ...withoutDiff } = pullView;
    const logs: Array<unknown> = [];
    return using({ "pull view 12": answer(withoutDiff) }, (provider) =>
      Effect.gen(function* () {
        const detail = yield* provider.getChangeRequest(pull);
        assert.strictEqual(detail.body, "Fixes #7.");
        assert.deepStrictEqual(logs, [
          [
            "Tangled returned no diff, so its size is shown as zero",
            { repository: "alice.test/core", number: 12 },
          ],
        ]);
      }),
    ).pipe(
      Effect.provide(
        Logger.layer([Logger.make(({ message }) => logs.push(message))], {
          mergeWithExisting: false,
        }),
      ),
    );
  });

  it.effect("offers workflow approval only while one is blocked", () =>
    using({ "pipeline list": answer([pipelineList[1]]) }, (provider) =>
      Effect.gen(function* () {
        const permissions = yield* provider.getViewerPermissions(pull);
        assert.deepStrictEqual(permissions.actions, ["merge", "close", "reopen"]);
        assert.strictEqual(permissions.headSha, SHA);
      }),
    ),
  );

  it.effect("has no checks without a spindle, and says so when the spindle is down", () =>
    Effect.gen(function* () {
      const checks = (stderr: string) =>
        using({ "pipeline list": failed(stderr) }, (provider) =>
          provider.getChangeRequestChecks!(pull),
        );
      const none = yield* checks(
        "Error: alice.test/core has no spindle\nHint: set a spindle in the repository settings on the web",
      );
      assert.deepStrictEqual(none.checks, []);
      const down = yield* checks(
        "Error: org.tangled.ci.listPipelines: error sending request\nHint: the spindle of this repository could not be reached",
      );
      assert.deepStrictEqual(
        down.checks.map((check) => check.status),
        ["pending"],
      );
      const other = yield* Effect.flip(checks("Error: something else"));
      assert.strictEqual(other.reason, "failed");
    }),
  );

  it.effect("does not show an issue as a pull request", () =>
    using({ "pull view 7": answer(issueView) }, (provider) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(provider.getChangeRequest({ ...pull, number: 7 }));
        assert.strictEqual(error.reason, "not-found");
      }),
    ),
  );

  it.effect("reads the diff and each file's revision, and fails when Tangled leaves it out", () =>
    Effect.gen(function* () {
      yield* using({}, (provider) =>
        Effect.gen(function* () {
          const diff = yield* provider.getDiff(pull);
          assert.strictEqual(diff.patch, pullView.diff.text);
          const { revisions } = yield* provider.getFileRevisions!({
            ...pull,
            paths: ["query.sql", "gone.txt"],
          });
          assert.strictEqual(revisions.get("query.sql"), "2222222");
          assert.strictEqual(revisions.get("gone.txt"), "");
        }),
      );
      const { diff: _diff, ...withoutDiff } = pullView;
      const error = yield* using({ "pull view 12": answer(withoutDiff) }, (provider) =>
        Effect.flip(provider.getDiff(pull)),
      );
      assert.strictEqual(error.reason, "failed");
    }),
  );
});

describe("conversation", () => {
  it.effect("shows comments with handles and reactions, and lets the viewer edit their own", () =>
    using({}, (provider) =>
      Effect.gen(function* () {
        const activity = yield* provider.getChangeRequestActivity(pull);
        const reactions = [
          { content: "rocket" as const, count: 2, actors: ["bob.test"], viewerHasReacted: true },
        ];
        assert.deepStrictEqual(
          activity.comments.map((comment) => [
            comment.author?.login,
            comment.canEdit,
            comment.reactions,
          ]),
          [
            ["carol.test", false, []],
            ["alice.test", true, reactions],
          ],
        );
        assert.deepStrictEqual(activity.reactions, reactions);
      }),
    ),
  );

  it.effect("still shows comments when handles and reactions cannot be read", () =>
    using(unenriched, (provider) =>
      Effect.gen(function* () {
        const activity = yield* provider.getChangeRequestActivity(pull);
        assert.deepStrictEqual(
          activity.comments.map((comment) => comment.author?.login),
          ["did:plc:carol", "alice.test"],
        );
      }),
    ),
  );

  it.effect("wakes a watch for a new round, comment, check or state, and otherwise not", () =>
    Effect.gen(function* () {
      const read = (overrides: Answers) =>
        using(overrides, (provider) => provider.getChangeRequestWatchFingerprint!(pull));
      const before = yield* read({});
      assert.deepStrictEqual(yield* read({}), before);
      assert.isTrue(before?.coversDetail);
      for (const changed of [
        { "pull view 12": answer({ ...pullView, state: "completed" }) },
        { "pipeline list": answer([pipelineList[1]]) },
        {
          "util api org.tangled.temp.review.listPatches": patches("retry-knots", {
            oid: "b".repeat(40),
          }),
        },
      ]) {
        const after = yield* read(changed);
        assert.notStrictEqual(after?.status, before?.status);
        assert.strictEqual(after?.remarks, before?.remarks);
      }
      const commented = yield* read({
        "pull view 12": answer({ ...pullView, comments: pullView.comments.slice(1) }),
      });
      assert.notStrictEqual(commented?.remarks, before?.remarks);
      assert.strictEqual(commented?.status, before?.status);
    }),
  );
});

describe("writing", () => {
  const done = answer({ uri: TICKET });
  const writes = {
    "pull merge": done,
    "pull close": done,
    "pull reopen": done,
    "pull edit": done,
    "pull label": done,
    comment: done,
    reaction: done,
    "pipeline approve": answer(""),
    "pipeline retry": answer(""),
  };

  it.effect.each<[PullRequestAction, object, string]>([
    ["merge", {}, "pull merge 12 --merge"],
    ["merge", { mergeMethod: "squash" }, "pull merge 12 --squash"],
    ["merge", { mergeMethod: "rebase" }, "pull merge 12 --rebase"],
    ["close", {}, "pull close 12"],
    ["reopen", {}, "pull reopen 12"],
    ["approve-workflows", {}, "pipeline approve --pipeline 3mzpipeline33"],
  ])("runs %s %o", ([action, options, line]) =>
    using(writes, (provider, calls) =>
      Effect.gen(function* () {
        yield* provider.runAction({ ...pull, action, ...options });
        assert.strictEqual(calls.at(-1)?.line, line);
        assert.strictEqual(calls.at(-1)?.repository, "alice.test/core");
      }),
    ),
  );

  it.effect("passes on why the CLI refused", () =>
    using(
      {
        "pull merge": failed(
          "Error: Only the owner and collaborators of alice.test/core can merge pull requests",
        ),
      },
      (provider) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(provider.runAction({ ...pull, action: "merge" }));
          assert.strictEqual(error.reason, "forbidden");
          assert.include(error.detail, "Only the owner and collaborators");
        }),
    ),
  );

  it.effect("sends text over stdin, and keeps an option apart from what a user typed", () =>
    using(writes, (provider, calls) =>
      Effect.gen(function* () {
        yield* provider.comment({ ...pull, body: "--looks good" });
        yield* provider.updateComment!({
          ...pull,
          commentId: "3mzpinned2222",
          kind: "issue-comment",
          body: "edited",
        });
        yield* provider.updateChangeRequest!({ ...pull, title: "-fix", body: "" });
        yield* provider.updateChangeRequest!({ ...pull, title: "Fix" });
        yield* provider.setLabels!({ ...pull, labels: ["-odd", "Bug"], applied: true });
        yield* provider.setLabels!({ ...pull, labels: ["-odd", "Bug"], applied: false });
        assert.deepStrictEqual(
          calls.map(({ line, stdin }) => [line, stdin]),
          [
            ["comment create 12 --body -", "--looks good"],
            ["comment edit --body - -- 3mzpinned2222", "edited"],
            ["pull edit 12 --title=-fix --body -", ""],
            ["pull edit 12 --title=Fix", undefined],
            ["pull label 12 -- -odd Bug", undefined],
            ["pull label 12 --remove=-odd --remove=Bug", undefined],
          ],
        );
      }),
    ),
  );

  it.effect("adds a reaction by its emoji and takes it back by its record", () =>
    using(writes, (provider, calls) =>
      Effect.gen(function* () {
        const react = (input: object) =>
          provider.setReaction({ ...pull, content: "rocket", reacted: true, ...input });
        yield* react({});
        yield* react({ subjectId: "3mzpinned2222" });
        yield* react({ reacted: false });
        yield* react({ reacted: false, subjectId: "3mzpinned2222" });
        yield* react({ reacted: false, content: "heart" });
        assert.deepStrictEqual(lines(calls, "reaction"), [
          "reaction create 🚀 --on=12",
          "reaction create 🚀 --on-comment=3mzpinned2222",
          `reaction delete ${MINE}`,
          `reaction delete ${MINE}`,
        ]);
      }),
    ),
  );

  it.effect("takes an edit that changes nothing as done, and no other failure", () =>
    using(
      {
        "pull edit": failed(`Error: ${TICKET} already has these values, so the edit was not made`),
        "comment edit": failed("Error: 3mzpinned2222 did not change"),
        "comment create": failed("Error: 3mzpinned2222 did not change"),
      },
      (provider) =>
        Effect.gen(function* () {
          yield* provider.updateChangeRequest!({ ...pull, title: "Same" });
          yield* provider.updateComment!({
            ...pull,
            commentId: "3mzpinned2222",
            kind: "issue-comment",
            body: "same",
          });
          yield* Effect.flip(provider.comment({ ...pull, body: "same" }));
        }),
    ),
  );

  it.effect("does not say a reaction is gone when it may still be there", () =>
    Effect.gen(function* () {
      const remove = (overrides: Answers, input: object) =>
        using({ ...writes, ...overrides }, (provider) =>
          Effect.flip(
            provider.setReaction({ ...pull, content: "rocket", reacted: false, ...input }),
          ),
        );
      const missing = yield* remove({}, { subjectId: "3mzelsewhere2" });
      assert.strictEqual(missing.reason, "not-found");
      const unnamed = yield* remove(
        {
          [`${ENRICH} --method post --field xrpc=org.tangled.track.getTicketView`]: answer({
            output: {},
            data: {
              [TICKET]: {
                [REACTIONS_SOURCE]: {
                  [REACTIONS_TYPE]: {
                    reactions: [{ reaction: "🚀", count: 1, reactors: ["did:plc:alice"] }],
                  },
                },
              },
            },
          }),
        },
        {},
      );
      assert.include(unnamed.detail, "did not say which reaction is yours");
    }),
  );

  it.effect("refuses what Tangled has no way to do", () =>
    using({}, (provider) =>
      Effect.gen(function* () {
        for (const refused of [
          provider.submitReview({ ...pull, verdict: "approve", body: "", comments: [] }),
          provider.setReviewerRequest({ ...pull, reviewers: [], requested: true }),
          provider.replyToThread({ ...pull, threadId: "1", body: "" }),
          provider.setThreadResolution({ ...pull, threadId: "1", resolved: true }),
          provider.runAction({ ...pull, action: "draft" }),
          provider.runAction({ ...pull, action: "merge", mergeMethod: "fast-forward" }),
        ]) {
          const error = yield* Effect.flip(refused);
          assert.strictEqual(error.reason, "failed");
          assert.include(error.detail, "Tangled does not support");
        }
      }),
    ),
  );
});

describe("labels and references", () => {
  it.effect("marks the labels a pull request has", () =>
    using({}, (provider) =>
      Effect.gen(function* () {
        const { candidates } = yield* provider.listLabelCandidates!(pull);
        assert.deepStrictEqual(candidates, [
          { name: "Bug", color: "ef4444", description: null, isApplied: true },
          { name: "good first issue", color: null, description: null, isApplied: false },
        ]);
      }),
    ),
  );

  it.effect("finds issues and pull requests by title or number", () =>
    using({ "pull view 7": answer(issueView) }, (provider) =>
      Effect.gen(function* () {
        const search = (query: string) =>
          provider.searchRepositoryReferences!({ ...repo, query, sigil: "#" }).pipe(
            Effect.map(({ items }) => items.map((item) => [item.reference, item.kind, item.state])),
          );
        assert.deepStrictEqual(yield* search("changelog"), [["#11", "change-request", "merged"]]);
        assert.deepStrictEqual(yield* search("7"), [["#7", "issue", "open"]]);
      }),
    ),
  );
});

describe("workflow runs", () => {
  const lint = { name: "Lint", url: null, nativeId: "3mzpipeline22/lint.yml" };
  const build = { name: "build.yml", url: null, nativeId: "3mzpipeline22/build.yml" };
  const ndjson = pipelineLogs.map((frame) => `${JSON.stringify(frame)}\n`).join("");
  const encoder = new TextEncoder();

  it.effect("reads the end of a log, and what a running workflow printed so far", () =>
    using(
      {
        "pipeline logs --pipeline 3mzpipeline22 --json -- build.yml": (input) => {
          input.onStdoutChunk?.(encoder.encode(ndjson));
          return failed("Error: operation timed out", 8)(input);
        },
        "pipeline logs --pipeline 3mzpipeline22 --json -- lint.yml": (input) => ({
          ...answer("")(input),
          stdout: ndjson,
        }),
      },
      (provider) =>
        Effect.gen(function* () {
          const logs = yield* provider.getCheckLogs!({
            ...repo,
            tailLines: 1,
            checks: [lint, build, { name: "Spindle", url: null }],
          });
          assert.deepStrictEqual(
            logs.map(({ log, truncated, detail }) => [log, truncated, detail]),
            [
              ["✗ lint failed", true, null],
              ["✗ lint failed", true, "The log was still being written."],
              [null, false, "Tangled holds no log for this check."],
            ],
          );
        }),
    ),
  );

  it.effect("retries a pipeline's workflows together and reports each one", () =>
    using(
      {
        "pipeline retry --pipeline 3mzpipeline22": answer(""),
        "pipeline retry --pipeline 3mzpipeline33": failed("Error: the pipeline is still running"),
      },
      (provider, calls) =>
        Effect.gen(function* () {
          const results = yield* provider.rerunChecks!({
            ...repo,
            checks: [
              lint,
              { name: "deploy.yml", url: null, nativeId: "3mzpipeline33/deploy.yml" },
              build,
            ],
          });
          assert.deepStrictEqual(
            results.map(({ name, rerun, detail }) => [name, rerun, detail]),
            [
              ["Lint", true, null],
              ["deploy.yml", false, "the pipeline is still running"],
              ["build.yml", true, null],
            ],
          );
          assert.strictEqual(
            calls[0]?.line,
            "pipeline retry --pipeline 3mzpipeline22 --workflow=lint.yml --workflow=build.yml",
          );
        }),
    ),
  );
});
