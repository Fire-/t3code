import { assert, describe, it } from "@effect/vitest";
import type { IssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";

import { answer, failed, fakeTangled } from "./__fixtures__/fakeTangled.ts";
import issueList from "./__fixtures__/issue-list.json" with { type: "json" };
import issueView from "./__fixtures__/issue-view.json" with { type: "json" };
import labelList from "./__fixtures__/label-list.json" with { type: "json" };
import pullView from "./__fixtures__/pull-view.json" with { type: "json" };
import repoView from "./__fixtures__/repo-view.json" with { type: "json" };
import * as TangledIssueTracker from "./TangledIssueTracker.ts";
import { MINI_DOC_TYPE, REACTIONS_SOURCE, REACTIONS_TYPE } from "./tangledMappers.ts";

const TICKET = "at://did:plc:repo/org.tangled.track.ticket/7";
const COMMENT = "at://did:plc:repo/org.tangled.feed.comment/3mzcomment222";
const MINE = "at://did:plc:repo/org.tangled.feed.reaction/3mzreaction22";
const ENRICH = "util api org.tangled.query.enrichResponse";
const ACCOUNT = `util api ${MINI_DOC_TYPE} --field identifier=`;
const repo = { cwd: "/repo", scope: "alice.test/core", host: "tangled.org" };
const issue = { ...repo, key: "7" };
const list = {
  ...repo,
  state: "all",
  involvement: "all",
  viewer: "alice.test",
  sort: "updated",
  limit: 30,
} as const;

const rocket = {
  [REACTIONS_SOURCE]: {
    [REACTIONS_TYPE]: {
      reactions: [{ reaction: "🚀", count: 1, reactors: ["did:plc:alice"], viewer: { uri: MINE } }],
    },
  },
};

const answers = {
  "auth status": answer([
    { current: true, handle: "alice.test", did: "did:plc:alice", valid: true, status: "valid" },
  ]),
  "issue list": answer(issueList),
  "issue view 7": answer(issueView),
  "issue view 3mzissue22222": answer(issueList[2]),
  "issue view 6": answer(issueList[1]),
  "issue view 12": answer(pullView),
  "label list --limit 1000 ": answer(labelList),
  "repo view": answer(repoView),
  "repo collaborator list": answer(
    ["did:plc:bob", "did:plc:carol"].map((subject) => ({
      subject,
      addedBy: "did:plc:alice",
      createdAt: "2026-11-20T09:00:00.000Z",
      effectiveSince: "2026-11-20T09:00:00.000Z",
    })),
  ),
  [`${ACCOUNT}did:plc:alice`]: answer({ did: "did:plc:alice", handle: "alice.test" }),
  [`${ACCOUNT}did:plc:bob`]: answer({ did: "did:plc:bob", handle: "bob.test" }),
  [`${ACCOUNT}bob.test`]: answer({ did: "did:plc:bob", handle: "bob.test" }),
  [`${ACCOUNT}did:plc:carol`]: failed("Error: the appview answered 500"),
  [`${ENRICH} --method post --field xrpc=org.tangled.track.getTicketView`]: answer({
    output: {},
    data: {
      [TICKET]: rocket,
      "did:plc:bob": {
        "org.tangled.track.ticket:.repo": { [MINI_DOC_TYPE]: { handle: "bob.test" } },
      },
    },
  }),
  [`${ENRICH} --method post --field xrpc=org.tangled.feed.listComments`]: answer({
    output: { items: [{ uri: COMMENT }] },
    data: { [COMMENT]: rocket },
  }),
  "issue create": answer({ uri: "at://did:plc:repo/org.tangled.track.ticket/13" }),
  "issue edit": answer({ uri: TICKET }),
  "issue label": answer({ uri: TICKET }),
  "issue assign": answer({ uri: TICKET }),
  "issue close": answer({ uri: TICKET }),
  "issue reopen": answer({ uri: TICKET }),
  "comment create": answer({ uri: COMMENT }),
  "reaction create": answer({ uri: MINE }),
  "reaction delete": answer({ uri: MINE }),
};

const using = <A, E>(
  overrides: Parameters<typeof fakeTangled>[0],
  use: (
    tracker: IssueTrackerApi,
    calls: ReturnType<typeof fakeTangled>["calls"],
  ) => Effect.Effect<A, E>,
) => {
  const fake = fakeTangled({ ...answers, ...overrides });
  return TangledIssueTracker.make.pipe(
    Effect.flatMap((tracker) => use(tracker, fake.calls)),
    Effect.provide(fake.layer),
  );
};

describe("listing", () => {
  it.effect("names the assignees, which the CLI lists as DIDs", () =>
    using({}, (tracker, calls) =>
      Effect.gen(function* () {
        const page = yield* tracker.listIssues({ ...list, state: "open", limit: 1 });
        assert.deepStrictEqual(
          page.items[0]?.assignees.map(({ login }) => login),
          ["bob.test"],
        );
        assert.deepStrictEqual(
          page.items[0]?.labels.map(({ name }) => name),
          ["Bug"],
        );
        assert.include(
          calls.map(({ line }) => line),
          "issue list --state open --limit 2 --order newest --template json",
        );
      }),
    ),
  );

  it.effect("keeps the DID of an assignee whose handle cannot be read", () =>
    using({ [`${ACCOUNT}did:plc:bob`]: failed("Error: the appview answered 500") }, (tracker) =>
      Effect.gen(function* () {
        const { items } = yield* tracker.listIssues({ ...list, limit: 1 });
        assert.deepStrictEqual(
          items[0]?.assignees.map(({ login }) => login),
          ["did:plc:bob"],
        );
      }),
    ),
  );

  it.effect("continues after the last row it delivered", () =>
    using({}, (tracker) =>
      Effect.gen(function* () {
        const first = yield* tracker.listIssues({ ...list, limit: 2 });
        assert.deepStrictEqual(
          first.items.map(({ key }) => key),
          ["7", "6"],
        );
        const second = yield* tracker.listIssues({ ...list, limit: 2, cursor: first.nextCursor! });
        assert.deepStrictEqual(
          second.items.map(({ key }) => key),
          ["3mzissue22222"],
        );
        assert.isNull(second.nextCursor);
      }),
    ),
  );

  it.effect("reads only the rows a page needs, and more when newer issues moved it", () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({
      ...issueList[0],
      uri: `at://did:plc:repo/org.tangled.track.ticket/${140 - index}`,
      value: {
        ...issueList[0]!.value,
        createdAt: `2026-11-22T12:00:${String(59 - index).padStart(2, "0")}.000Z`,
      },
    }));
    let listed = rows.slice(20);
    return using(
      {
        "issue list": (input) =>
          answer(listed.slice(0, Number(input.args[input.args.indexOf("--limit") + 1])))(input),
      },
      (tracker, calls) =>
        Effect.gen(function* () {
          const limits = () =>
            calls.flatMap(({ line }) => /^issue list .*--limit (\d+)/u.exec(line)?.[1] ?? []);
          const read = (cursor?: string) =>
            tracker
              .listIssues({ ...list, limit: 3, ...(cursor === undefined ? {} : { cursor }) })
              .pipe(Effect.map((page) => ({ ...page, keys: page.items.map(({ key }) => key) })));
          const first = yield* read();
          assert.deepStrictEqual(first.keys, ["120", "119", "118"]);
          const second = yield* read(first.nextCursor!);
          assert.deepStrictEqual(second.keys, ["117", "116", "115"]);
          assert.deepStrictEqual(limits(), ["4", "7"]);
          listed = rows;
          const third = yield* read(second.nextCursor!);
          assert.deepStrictEqual(third.keys, ["114", "113", "112"]);
          assert.deepStrictEqual(limits().slice(2), ["10", "20", "40"]);
          yield* tracker.listIssues({ ...list, limit: 3, query: "hangs" });
          assert.strictEqual(limits().at(-1), "1000");
        }),
    );
  });

  it.effect("matches people, text and labels itself, since Tangled only filters by state", () =>
    using({}, (tracker) =>
      Effect.gen(function* () {
        const keys = (narrow: object) =>
          tracker
            .listIssues({ ...list, ...narrow })
            .pipe(Effect.map(({ items }) => items.map(({ key }) => key)));
        assert.deepStrictEqual(yield* keys({ involvement: "authored" }), ["6", "3mzissue22222"]);
        assert.deepStrictEqual(yield* keys({ involvement: "assigned" }), []);
        assert.deepStrictEqual(yield* keys({ assignee: "bob.test" }), ["7"]);
        assert.deepStrictEqual(yield* keys({ labels: ["bug"] }), ["7"]);
        assert.deepStrictEqual(yield* keys({ labels: ["bug", "good first issue"] }), []);
        assert.deepStrictEqual(yield* keys({ query: "slow hang" }), ["7"]);
      }),
    ),
  );
});

describe("reading", () => {
  it.effect("reads an issue with its comments, reactions and handles", () =>
    using({}, (tracker) =>
      Effect.gen(function* () {
        const detail = yield* tracker.getIssue(issue);
        assert.strictEqual(detail.displayKey, "#7");
        assert.strictEqual(detail.body, "steps:\n1. push\n2. watch it hang");
        assert.deepStrictEqual(
          detail.assignees.map(({ login }) => login),
          ["bob.test"],
        );
        assert.deepStrictEqual(
          detail.reactions?.map(({ content }) => content),
          ["rocket"],
        );
        assert.lengthOf(detail.comments, 3);
        assert.deepStrictEqual(
          detail.comments[0]?.reactions?.map(({ content }) => content),
          ["rocket"],
        );
        assert.deepStrictEqual(
          detail.states.map(({ name }) => name),
          ["Open", "Closed"],
        );
      }),
    ),
  );

  it.effect("reads an unnumbered issue, and offers Completed only where it is current", () =>
    using({}, (tracker) =>
      Effect.gen(function* () {
        const old = yield* tracker.getIssue({ ...repo, key: "3mzissue22222" });
        assert.strictEqual(old.key, "3mzissue22222");
        assert.strictEqual(old.state.name, "Closed");
        const done = yield* tracker.getIssue({ ...repo, key: "6" });
        assert.strictEqual(done.state.name, "Completed");
        assert.include(
          done.states.map(({ name }) => name),
          "Completed",
        );
      }),
    ),
  );

  it.effect("says a pull request's number is not an issue, and leaves it out of summaries", () =>
    using({}, (tracker) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(tracker.getIssue({ ...repo, key: "12" }));
        assert.strictEqual(error.reason, "not-found");
        const summaries = yield* tracker.getIssueSummaries!({ ...repo, keys: ["12", "7"] });
        assert.deepStrictEqual(
          summaries.map(({ key }) => key),
          ["7"],
        );
      }),
    ),
  );
});

describe("writing", () => {
  it.effect("creates an issue with its labels and assignees", () =>
    using({}, (tracker, calls) =>
      Effect.gen(function* () {
        const created = yield* tracker.create!({
          ...repo,
          title: "-- It hangs",
          body: "every time",
          labels: ["Bug"],
          assignees: ["bob.test"],
        });
        assert.deepStrictEqual(created, {
          key: "13",
          displayKey: "#13",
          url: "https://tangled.org/alice.test/core/issues/13",
        });
        assert.deepStrictEqual(calls, [
          {
            line: "issue create --title=-- It hangs --body - --label=Bug --assign=bob.test --template json",
            repository: "alice.test/core",
            stdin: "every time",
          },
        ]);
      }),
    ),
  );

  it.effect("comments, and replaces the labels and assignees it is given", () =>
    using({}, (tracker, calls) =>
      Effect.gen(function* () {
        yield* tracker.comment!({ ...issue, body: "Which knot?" });
        yield* tracker.update!({ ...issue, labels: ["Bug"], assignees: [] });
        yield* tracker.update!({ ...issue, title: "Pushing hangs", body: "" });
        assert.deepStrictEqual(
          calls.map(({ line, stdin }) => [line, stdin]),
          [
            ["comment create 7 --body -", "Which knot?"],
            ["issue label 7 --clear -- Bug", undefined],
            ["issue assign 7 --clear", undefined],
            ["issue edit 7 --title=Pushing hangs --body -", ""],
          ],
        );
      }),
    ),
  );

  it.effect("takes an edit that changes nothing as done", () =>
    using(
      {
        "issue edit": failed(`Error: ${TICKET} already has these values, so the edit was not made`),
      },
      (tracker) => tracker.update!({ ...issue, labels: ["Bug"], title: "Same" }),
    ),
  );

  it.effect("closes and reopens, and refuses the state the CLI cannot write", () =>
    using({}, (tracker, calls) =>
      Effect.gen(function* () {
        yield* tracker.setState!({ ...issue, state: "Closed" });
        yield* tracker.setState!({ ...issue, state: "Open" });
        const error = yield* Effect.flip(tracker.setState!({ ...issue, state: "Completed" }));
        assert.include(error.detail, "not mark it completed");
        assert.deepStrictEqual(
          calls.map(({ line }) => line),
          ["issue close 7", "issue reopen 7"],
        );
      }),
    ),
  );

  it.effect("adds a reaction, and removes the viewer's own", () =>
    using({}, (tracker, calls) =>
      Effect.gen(function* () {
        const reaction = { ...issue, content: "rocket" } as const;
        yield* tracker.setReaction!({ ...reaction, reacted: true });
        yield* tracker.setReaction!({ ...reaction, subjectId: "3mzcomment222", reacted: false });
        assert.deepStrictEqual(
          calls.filter(({ line }) => line.startsWith("reaction")).map(({ line }) => line),
          ["reaction create 🚀 --on=7", `reaction delete ${MINE}`],
        );
      }),
    ),
  );

  it.effect("offers the labels, the owner and the collaborators", () =>
    using({}, (tracker) =>
      Effect.gen(function* () {
        const candidates = yield* tracker.listCandidates!(repo);
        assert.deepStrictEqual(
          candidates.labels.map(({ name }) => name),
          ["Bug", "good first issue"],
        );
        assert.deepStrictEqual(
          candidates.assignees.map(({ login }) => login),
          ["alice.test", "bob.test", "did:plc:carol"],
        );
      }),
    ),
  );
});
