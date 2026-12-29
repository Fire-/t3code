import { describe, expect, it } from "@effect/vitest";
import type { PullRequestReactionContent } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";

import issueList from "./__fixtures__/issue-list.json" with { type: "json" };
import issueView from "./__fixtures__/issue-view.json" with { type: "json" };
import labelList from "./__fixtures__/label-list.json" with { type: "json" };
import pipelineLogs from "./__fixtures__/pipeline-logs.json" with { type: "json" };
import pipelineList from "./__fixtures__/pipeline-list.json" with { type: "json" };
import pullList from "./__fixtures__/pull-list.json" with { type: "json" };
import pullView from "./__fixtures__/pull-view.json" with { type: "json" };
import {
  enrichedHandles,
  formatPipelineLogs,
  mapChecks,
  mapIssue,
  mapIssueComments,
  mapPull,
  mapPullComments,
  mapReactions,
  MINI_DOC_TYPE,
  parseCheckId,
  patchStats,
  REACTIONS_SOURCE,
  REACTIONS_TYPE,
  TANGLED_REACTIONS,
  unnamedAccounts,
  viewerReactionUri,
} from "./tangledMappers.ts";
import {
  decodeLabelList,
  decodePipelineList,
  decodeTicketList,
  decodeTicketView,
  type TangledPatch,
} from "./tangledSchemas.ts";

const REPOSITORY = "alice.test/core";
const SHA256 = "ab".repeat(32);
const handles = new Map([
  ["did:plc:alice", "alice.test"],
  ["did:plc:bob", "bob.test"],
]);
const context = decodeLabelList(JSON.stringify(labelList)).pipe(
  Effect.map((labels) => ({ repository: REPOSITORY, labels, handles })),
);
const patch = (source: TangledPatch["source"]): TangledPatch => ({
  head: { oid: SHA256 },
  source,
  createdAt: "2026-11-24T08:00:00Z",
});

describe("pull requests", () => {
  it.effect("maps each state, and drops a pull request that has no number", () =>
    Effect.gen(function* () {
      const tickets = yield* decodeTicketList(JSON.stringify(pullList));
      const { labels } = yield* context;
      const pulls = tickets.map((ticket) =>
        mapPull(ticket, { repository: REPOSITORY, labels, handles }, { patch: null }),
      );
      expect(pulls[0]).toMatchObject({
        number: 12,
        title: "Retry a knot that times out",
        url: "https://tangled.org/alice.test/core/pulls/12",
        author: { login: "bob.test" },
        headBranch: "pulls/12",
        baseBranch: "main",
        state: "open",
        labels: [{ name: "Bug", color: "ef4444" }],
      });
      expect(pulls[1]).toMatchObject({
        state: "merged",
        createdAt: "2026-11-21T07:00:00.000Z",
        updatedAt: "2026-11-21T07:00:00.000Z",
      });
      expect(pulls[1]).not.toHaveProperty("mergedAt");
      expect(pulls[2]).toMatchObject({
        state: "closed",
        author: { login: "did:plc:carol" },
      });
      expect(pulls[3]).toBeNull();
    }),
  );

  it.effect("takes the head from the latest patch, and marks a fork by its repository", () =>
    Effect.gen(function* () {
      const [ticket] = yield* decodeTicketList(JSON.stringify(pullList));
      const same = mapPull(ticket!, yield* context, {
        patch: patch({ repo: "did:plc:repo", branch: "retry-knots" }),
      });
      expect(same).toMatchObject({
        headBranch: "retry-knots",
        headRepositoryNameWithOwner: REPOSITORY,
        updatedAt: "2026-11-24T08:00:00.000Z",
      });
      const fork = { patch: patch({ repo: "did:plc:fork", branch: "main" }) };
      expect(mapPull(ticket!, yield* context, fork)?.headRepositoryNameWithOwner).toBeNull();
      expect(
        mapPull(ticket!, yield* context, { ...fork, forkRepository: "bob.test/core" }),
      ).toMatchObject({ headBranch: "main", headRepositoryNameWithOwner: "bob.test/core" });
    }),
  );

  it.effect("orders comments by time and names a knot-hosted one by its editor", () =>
    Effect.gen(function* () {
      const view = yield* decodeTicketView(JSON.stringify(pullView));
      const comments = mapPullComments(
        view.comments ?? [],
        handles,
        "https://tangled.org/alice.test/core/pulls/12",
      );
      expect(comments.map(({ id, author, url }) => [id, author?.login, url])).toEqual([
        [
          "3mzcomment222",
          "did:plc:carol",
          "https://tangled.org/alice.test/core/pulls/12#comment-3mzcomment222",
        ],
        [
          "3mzpinned2222",
          "alice.test",
          "https://tangled.org/alice.test/core/pulls/12#comment-3mzpinned2222",
        ],
      ]);
      expect([...unnamedAccounts(view, view.comments ?? [])].toSorted()).toEqual([
        "did:plc:alice",
        "did:plc:carol",
      ]);
    }),
  );

  it("counts changed lines that look like file headers, and a binary file", () => {
    expect(patchStats(pullView.diff.text)).toEqual({ additions: 3, deletions: 2, changedFiles: 2 });
    expect(patchStats("")).toEqual({ additions: 0, deletions: 0, changedFiles: 0 });
  });
});

describe("issues", () => {
  it.effect("maps each state, keeps an unnumbered issue, and drops a deleted label", () =>
    Effect.gen(function* () {
      const tickets = yield* decodeTicketList(JSON.stringify(issueList));
      const known = yield* context;
      const issues = tickets.map((ticket) => mapIssue(ticket, known));
      expect(issues[0]).toMatchObject({
        key: "7",
        displayKey: "#7",
        url: "https://tangled.org/alice.test/core/issues/7",
        state: { category: "open", name: "Open" },
        assignees: [{ login: "bob.test" }],
        labels: [{ name: "Bug", color: "ef4444" }],
      });
      expect(issues[1]?.state).toEqual({
        category: "closed",
        name: "Completed",
        closeReason: "completed",
      });
      expect(issues[2]).toMatchObject({
        key: "3mzissue22222",
        displayKey: "3mzissue22222",
        state: { category: "closed", name: "Closed" },
        closedAt: null,
      });
    }),
  );

  it.effect("does not show a pull request as an issue", () =>
    Effect.gen(function* () {
      const [pull] = yield* decodeTicketList(JSON.stringify(pullList));
      expect(mapIssue(pull!, yield* context)).toBeNull();
    }),
  );

  it.effect("links a reply to the comment it answers", () =>
    Effect.gen(function* () {
      const view = yield* decodeTicketView(JSON.stringify(issueView));
      const comments = mapIssueComments(view.comments ?? [], handles, "https://t/issues/7");
      expect(comments.map(({ body }) => body)).toEqual([
        "Which knot?",
        "Same here.",
        "[In reply to alice.test](https://t/issues/7#comment-3mzcomment222)\n\nknot1.",
      ]);
    }),
  );
});

describe("reactions", () => {
  const uri = "at://did:plc:repo/org.tangled.track.ticket/12";
  const mine = "at://did:plc:repo/org.tangled.feed.reaction/3mzreaction22";
  const enriched = (reactions: ReadonlyArray<unknown>) => ({
    [uri]: { [REACTIONS_SOURCE]: { [REACTIONS_TYPE]: { reactions } } },
    "did:plc:bob": { [REACTIONS_SOURCE]: { [MINI_DOC_TYPE]: { handle: "bob.test" } } },
    "did:plc:carol": { [REACTIONS_SOURCE]: { [MINI_DOC_TYPE]: { handle: "handle.invalid" } } },
  });

  it("maps every shared reaction from its emoji and drops the rest", () => {
    const contents = Object.keys(TANGLED_REACTIONS) as ReadonlyArray<PullRequestReactionContent>;
    const data = enriched(
      ["🦀", "👍", "👎", "😆", "🎉", "🫤", "❤️", "🚀", "👀"].map((reaction) => ({
        reaction,
        count: 1,
        reactors: ["did:plc:bob"],
      })),
    );
    expect(contents).toHaveLength(8);
    expect(mapReactions(data, uri, enrichedHandles(data), null)).toEqual(
      contents.map((content) => ({
        content,
        count: 1,
        actors: ["bob.test"],
        viewerHasReacted: false,
      })),
    );
  });

  it("counts the viewer without listing them, and finds the record that undoes it", () => {
    const data = enriched([
      {
        reaction: "🚀",
        count: 3,
        reactors: ["did:plc:alice", "did:plc:bob", "did:plc:carol"],
        viewer: { uri: mine },
      },
    ]);
    expect(mapReactions(data, uri, enrichedHandles(data), "did:plc:alice")).toEqual([
      {
        content: "rocket",
        count: 3,
        actors: ["bob.test", "did:plc:carol"],
        viewerHasReacted: true,
      },
    ]);
    expect(viewerReactionUri(data, uri, "rocket")).toBe(mine);
    expect(viewerReactionUri(data, uri, "heart")).toBeNull();
  });
});

describe("pipelines", () => {
  it.effect("shows each workflow's latest run, failures first", () =>
    Effect.gen(function* () {
      const pipelines = yield* decodePipelineList(JSON.stringify(pipelineList));
      const checks = mapChecks(pipelines, REPOSITORY);
      expect(checks.map(({ name, status, nativeId }) => [name, status, nativeId])).toEqual([
        ["Lint", "failure", "3mzpipeline22/lint.yml"],
        ["build.yml", "pending", "3mzpipeline33/build.yml"],
        ["deploy.yml", "action-required", "3mzpipeline33/deploy.yml"],
      ]);
      expect(checks[0]).toMatchObject({
        description: "The step exited with code 1.",
        url: "https://tangled.org/alice.test/core/pipelines/3mzpipeline22/workflow/lint.yml",
      });
      expect(parseCheckId("3mzpipeline22/lint.yml")).toEqual({
        pipeline: "3mzpipeline22",
        workflow: "lint.yml",
      });
    }),
  );

  it.effect("takes the first listed run as the latest when pipelines carry no date", () =>
    Effect.gen(function* () {
      const undated = pipelineList.map(({ createdAt: _createdAt, ...pipeline }) => pipeline);
      const pipelines = yield* decodePipelineList(JSON.stringify(undated));
      const build = mapChecks(pipelines, REPOSITORY).find(({ name }) => name === "build.yml");
      expect(build?.nativeId).toBe("3mzpipeline33/build.yml");
    }),
  );

  it("prints logs as the CLI does, without colors or unreadable lines", () => {
    const ndjson = pipelineLogs.map((frame) => `${JSON.stringify(frame)}\n`).join("");
    expect(formatPipelineLogs(`${ndjson}{"workflow":"lint.y`)).toBe(
      "▸ lint\nbad message\n\n✗ lint failed",
    );
  });
});
