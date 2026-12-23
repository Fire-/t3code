import * as NodeUtil from "node:util";

import type {
  IssueComment,
  IssueLabel,
  IssueState,
  PullRequestActor,
  PullRequestCheckStatus,
  PullRequestComment,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestState,
} from "@t3tools/contracts";
import type { TrackerIssueSummary } from "@t3tools/source-control-core/server/IssueTracker";
import { dedupeChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import type {
  ProviderChangeRequest,
  ProviderCheck,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Option from "effect/Option";

import { repositoryWebUrl } from "../shared/definition.ts";
import {
  decodeHandle,
  decodePipelineLogFrame,
  decodeReactionSummary,
  type TangledAccount,
  type TangledComment,
  type TangledEnrichment,
  type TangledLabel,
  type TangledMarkup,
  type TangledPatch,
  type TangledPipeline,
  type TangledRepo,
  type TangledTicket,
} from "./tangledSchemas.ts";

/** Handles by DID, for the accounts the CLI names by DID alone. */
export type TangledHandles = ReadonlyMap<string, string>;

/** What a record needs besides itself to be shown. */
export interface TangledTicketContext {
  /** `owner/name`. */
  readonly repository: string;
  readonly labels: ReadonlyArray<TangledLabel>;
  readonly handles: TangledHandles;
}

/** The appview's word for a handle it could not confirm. */
export const INVALID_HANDLE = "handle.invalid";

export const TANGLED_REACTIONS: Record<PullRequestReactionContent, string> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  laugh: "😆",
  hooray: "🎉",
  confused: "🫤",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};
export const REACTIONS_SOURCE = "org.tangled.feed.reaction:subject";
export const REACTIONS_TYPE = "org.tangled.query.enrichResponse#reactions";
export const MINI_DOC_TYPE = "blue.microcosm.identity.resolveMiniDoc";

const OPEN: IssueState = { category: "open", name: "Open" };
const CLOSED: IssueState = { category: "closed", name: "Closed" };
export const COMPLETED: IssueState = {
  category: "closed",
  name: "Completed",
  closeReason: "completed",
};
/** The states the CLI can write. It reads `completed`, but closing an issue always writes `closed`. */
export const SETTABLE_ISSUE_STATES: ReadonlyArray<IssueState> = [OPEN, CLOSED];

export function mapIssueState(state: string): IssueState {
  return state === "completed" ? COMPLETED : state === "closed" ? CLOSED : OPEN;
}

export function mapPullState(state: string): PullRequestState {
  return state === "completed" ? "merged" : state === "closed" ? "closed" : "open";
}

/** The `did` and record key of `at://did/collection/rkey`. */
export function parseRecordUri(
  uri: string,
): { readonly did: string; readonly rkey: string } | null {
  const [, did, rkey] = /^at:\/\/([^/]+)\/[^/]+\/([^/?#]+)$/u.exec(uri) ?? [];
  return did && rkey ? { did, rkey } : null;
}

/** Null for a ticket from before Tangled numbered them, which has a record key alone. */
export function ticketNumber(rkey: string): number | null {
  const number = /^[1-9]\d*$/u.test(rkey) ? Number(rkey) : Number.NaN;
  return Number.isSafeInteger(number) ? number : null;
}

export function markupText(markup: TangledMarkup | null | undefined): string {
  return typeof markup === "string" ? markup : (markup?.text ?? "");
}

const accountDid = (account: TangledAccount) =>
  typeof account === "string" ? account : account.did;

export function mapActor(account: TangledAccount, handles: TangledHandles): PullRequestActor {
  const did = accountDid(account);
  const known = typeof account === "string" ? null : account;
  const handle = known?.handle && known.handle !== INVALID_HANDLE ? known.handle : handles.get(did);
  return { login: handle ?? did, name: null, avatarUrl: known?.avatar || null };
}

/** `owner/name`, by the owner's handle when the appview confirmed one. */
export function repositoryName(repo: TangledRepo): string | null {
  const owner =
    repo.ownerHandle && repo.ownerHandle !== INVALID_HANDLE ? repo.ownerHandle : repo.owner;
  return owner ? `${owner}/${repo.name}` : null;
}

/** A label definition as a picker shows it. Tangled stores a hex color with or without its `#`. */
export function mapLabel(label: TangledLabel): IssueLabel {
  return {
    name: label.name,
    color: (label.color || label.background)?.replace(/^#/u, "") || null,
  };
}

/** A ticket names its labels by key. A key with no definition is a deleted label. */
function ticketLabels(
  ticket: TangledTicket,
  labels: ReadonlyArray<TangledLabel>,
): ReadonlyArray<IssueLabel> {
  const byKey = new Map(labels.map((label) => [label.key, label]));
  return (ticket.value.tangledLabels ?? []).flatMap((token) => {
    const label = byKey.get(typeof token === "string" ? token : token.key);
    return label === undefined ? [] : [mapLabel(label)];
  });
}

/** Tangled dates a ticket's state and its patches, but not its edits or comments. */
function ticketDates(ticket: TangledTicket, patch?: TangledPatch | null) {
  const createdAt = toIsoUtc(ticket.value.createdAt);
  const stateUpdatedAt = ticket.stateUpdatedAt ? toIsoUtc(ticket.stateUpdatedAt) : null;
  const patchedAt = patch?.createdAt ? toIsoUtc(patch.createdAt) : null;
  const updatedAt = [stateUpdatedAt, patchedAt].reduce<string>(
    (latest, at) => (at !== null && at > latest ? at : latest),
    createdAt,
  );
  return { createdAt, updatedAt, endedAt: ticket.state === "open" ? null : stateUpdatedAt };
}

/** The repository a pull request comes from, by DID, when it is not the one it targets. */
export function patchFork(ticket: TangledTicket, patch: TangledPatch | null): string | null {
  const source = patch?.source?.repo;
  return source && source !== parseRecordUri(ticket.uri)?.did ? source : null;
}

/** Null for a ticket that is not a numbered pull request. */
export function mapPull(
  ticket: TangledTicket,
  context: TangledTicketContext,
  head: {
    readonly patch: TangledPatch | null;
    /** `owner/name` of `patchFork`, when it could be read. */
    readonly forkRepository?: string | null;
  },
): ProviderChangeRequest | null {
  const number = ticketNumber(parseRecordUri(ticket.uri)?.rkey ?? "");
  const baseBranch = ticket.value.targetBranch;
  if (number === null || !baseBranch) return null;
  const { createdAt, updatedAt, endedAt } = ticketDates(ticket, head.patch);
  const state = mapPullState(ticket.state);
  return {
    number,
    title: markupText(ticket.value.title).trim() || `#${number}`,
    url: `${repositoryWebUrl(context.repository)}/pulls/${number}`,
    author: mapActor(ticket.author, context.handles),
    // A pull request made from a pasted patch has no branch, and a long list looks up only some.
    headBranch: head.patch?.source?.branch || `pulls/${number}`,
    headRepositoryNameWithOwner:
      patchFork(ticket, head.patch) === null ? context.repository : (head.forkRepository ?? null),
    baseBranch,
    state,
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    closedAt: endedAt,
    mergedAt: state === "merged" ? endedAt : null,
    reviewRequestLogins: [],
    labels: ticketLabels(ticket, context.labels),
  };
}

/** Null for a pull request, which shares the issues' numbering. */
export function mapIssue(
  ticket: TangledTicket,
  context: TangledTicketContext,
): TrackerIssueSummary | null {
  const key = parseRecordUri(ticket.uri)?.rkey;
  if (key === undefined || ticket.value.targetBranch) return null;
  const { createdAt, updatedAt, endedAt } = ticketDates(ticket);
  const displayKey = ticketNumber(key) === null ? key : `#${key}`;
  return {
    key,
    displayKey,
    title: markupText(ticket.value.title).trim() || displayKey,
    url: `${repositoryWebUrl(context.repository)}/issues/${key}`,
    author: mapActor(ticket.author, context.handles),
    state: mapIssueState(ticket.state),
    createdAt,
    updatedAt,
    closedAt: endedAt,
    assignees: (ticket.value.assignees ?? []).map((account) => mapActor(account, context.handles)),
    labels: ticketLabels(ticket, context.labels),
    commentCount: Math.max(0, ticket.commentCount ?? 0),
  };
}

/** A knot-hosted comment's URI names the repository, so its writer is `editor` there. */
export function commentAuthorDid(comment: TangledComment): string | null {
  return comment.editor || (parseRecordUri(comment.uri)?.did ?? null);
}

/** Every account a ticket names by DID alone. */
export function unnamedAccounts(
  ticket: TangledTicket,
  comments: ReadonlyArray<TangledComment> = [],
): ReadonlySet<string> {
  const accounts = [ticket.author, ...(ticket.value.assignees ?? [])].flatMap((account) =>
    typeof account === "string" || !account.handle ? [accountDid(account)] : [],
  );
  return new Set([...accounts, ...comments.flatMap((comment) => commentAuthorDid(comment) ?? [])]);
}

function mapComments(
  comments: ReadonlyArray<TangledComment>,
  handles: TangledHandles,
  ticketUrl: string,
) {
  return comments
    .flatMap((comment) => {
      const id = parseRecordUri(comment.uri)?.rkey;
      const author = commentAuthorDid(comment);
      return id === undefined || author === null
        ? []
        : [
            {
              id,
              uri: comment.uri,
              replyTo: comment.replyTo?.uri ?? null,
              authorDid: author,
              author: mapActor(author, handles),
              body: markupText(comment.body),
              createdAt: toIsoUtc(comment.createdAt),
              url: `${ticketUrl}#comment-${encodeURIComponent(id)}`,
            },
          ];
    })
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function mapPullComments(
  comments: ReadonlyArray<TangledComment>,
  handles: TangledHandles,
  pullUrl: string,
  reactionsOf: (uri: string) => ReadonlyArray<PullRequestReaction> = () => [],
  viewerDid: string | null = null,
): ReadonlyArray<PullRequestComment> {
  return mapComments(comments, handles, pullUrl).map(
    ({ uri, replyTo: _replyTo, authorDid, ...comment }): PullRequestComment => ({
      ...comment,
      canEdit: authorDid === viewerDid,
      kind: "issue-comment",
      path: null,
      reviewState: null,
      reactions: reactionsOf(uri),
    }),
  );
}

/** Tangled threads replies one level deep; the conversation here is flat, so a reply says so. */
export function mapIssueComments(
  comments: ReadonlyArray<TangledComment>,
  handles: TangledHandles,
  issueUrl: string,
  reactionsOf: (uri: string) => ReadonlyArray<PullRequestReaction> = () => [],
): ReadonlyArray<IssueComment> {
  const mapped = mapComments(comments, handles, issueUrl);
  const byUri = new Map(mapped.map((comment) => [comment.uri, comment]));
  return mapped.map(({ uri, replyTo, authorDid: _authorDid, body, ...comment }): IssueComment => {
    const parent = replyTo === null ? undefined : byUri.get(replyTo);
    return {
      ...comment,
      body:
        parent === undefined
          ? body
          : `[In reply to ${parent.author.login}](${parent.url})\n\n${body}`,
      reactions: reactionsOf(uri),
    };
  });
}

/** The handles an enriched response carries, whichever record each came from. */
export function enrichedHandles(data: TangledEnrichment): TangledHandles {
  const handles = new Map<string, string>();
  for (const [did, sources] of Object.entries(data)) {
    for (const types of Object.values(sources)) {
      const doc = decodeHandle(types[MINI_DOC_TYPE]);
      if (Option.isSome(doc) && doc.value.handle !== INVALID_HANDLE) {
        handles.set(did, doc.value.handle);
      }
    }
  }
  return handles;
}

const reactionGroups = (data: TangledEnrichment, uri: string) =>
  Option.match(decodeReactionSummary(data[uri]?.[REACTIONS_SOURCE]?.[REACTIONS_TYPE]), {
    onNone: () => [],
    onSome: ({ reactions }) => reactions,
  });

const REACTION_CONTENTS = Object.entries(TANGLED_REACTIONS) as ReadonlyArray<
  [PullRequestReactionContent, string]
>;

/** The reactions on one record. Tangled can hold emoji outside the shared set, which are dropped. */
export function mapReactions(
  data: TangledEnrichment,
  uri: string,
  handles: TangledHandles,
  viewerDid: string | null,
): ReadonlyArray<PullRequestReaction> {
  const groups = new Map(reactionGroups(data, uri).map((group) => [group.reaction, group]));
  return REACTION_CONTENTS.flatMap(([content, emoji]) => {
    const group = groups.get(emoji);
    if (group === undefined || group.count < 1) return [];
    const reactors = group.reactors ?? [];
    return [
      {
        content,
        count: group.count,
        actors: reactors.flatMap((did) => (did === viewerDid ? [] : [handles.get(did) ?? did])),
        viewerHasReacted:
          group.viewer != null || (viewerDid !== null && reactors.includes(viewerDid)),
      },
    ];
  });
}

/** The viewer's own reaction record, which is what taking a reaction back deletes. */
export function viewerReactionUri(
  data: TangledEnrichment,
  uri: string,
  content: PullRequestReactionContent,
): string | null {
  return (
    reactionGroups(data, uri).find((group) => group.reaction === TANGLED_REACTIONS[content])?.viewer
      ?.uri ?? null
  );
}

/** Counts by hunk length, since a removed `-- text` line reads like a file header. */
export function patchStats(patch: string) {
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line.charAt(0);
      if (mark === "+") {
        additions += 1;
        newLeft -= 1;
      } else if (mark === "-") {
        deletions += 1;
        oldLeft -= 1;
      } else if (mark !== "\\") {
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      changedFiles += 1;
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
    if (hunk !== null) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
    }
  }
  return { additions, deletions, changedFiles };
}

function workflowStatus(status: string): PullRequestCheckStatus {
  switch (status) {
    case "success":
      return "success";
    case "failed":
    case "timeout":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "action-required";
    default:
      return "pending";
  }
}

/** Pipeline ids are record keys, which hold no slash. */
export function parseCheckId(
  nativeId: string,
): { readonly pipeline: string; readonly workflow: string } | null {
  const slash = nativeId.indexOf("/");
  return slash > 0 && slash < nativeId.length - 1
    ? { pipeline: nativeId.slice(0, slash), workflow: nativeId.slice(slash + 1) }
    : null;
}

/** Each workflow's latest run, since a push and its pull request each start a pipeline. */
export function mapChecks(
  pipelines: ReadonlyArray<TangledPipeline>,
  repository: string,
): ReadonlyArray<ProviderCheck> {
  return dedupeChecks(
    pipelines.flatMap((pipeline) =>
      pipeline.workflows.map((workflow) => ({
        workflowName: null,
        at: pipeline.createdAt,
        check: {
          name: workflow.name || workflow.id,
          status: workflowStatus(workflow.status),
          description:
            workflow.error || (workflow.status === "timeout" ? "The workflow timed out." : null),
          url: `${repositoryWebUrl(repository)}/pipelines/${encodeURIComponent(pipeline.id)}/workflow/${encodeURIComponent(workflow.id)}`,
          nativeId: `${pipeline.id}/${workflow.id}`,
        },
      })),
    ),
  );
}

/** `tangled pipeline logs --json` as the text the CLI prints for one workflow. */
export function formatPipelineLogs(ndjson: string): string {
  return ndjson
    .split("\n")
    .flatMap((line) => {
      const frame = Option.getOrNull(decodePipelineLogFrame(line));
      if (frame === null) return [];
      const content = NodeUtil.stripVTControlCharacters(frame.content ?? "").replace(
        /[\r\n]+$/u,
        "",
      );
      if (frame.status === "start") return [`▸ ${content}`];
      if (frame.outcome === "success") return [`✓ ${content}`];
      if (frame.outcome === "failed") return [`✗ ${content} failed`];
      return frame.stream ? [content] : [];
    })
    .join("\n");
}
