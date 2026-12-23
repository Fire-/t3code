import {
  type PullRequestCapabilities,
  type PullRequestListFilters,
  type PullRequestMergeMethod,
  type PullRequestReferenceCandidate,
  type PullRequestViewerPermissions,
  resolvePullRequestAuthorFilter,
} from "@t3tools/contracts";
import { parseDiffFileRevisions } from "@t3tools/source-control-core/server/diffFileRevisions";
import {
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderCheck,
  type ProviderCheckLog,
  type ProviderCheckReference,
  type ProviderRepositoryRef,
  PullRequestProviderError,
  type PullRequestProviderApi,
  tailLogLines,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { definition } from "../shared/definition.ts";
import * as TangledCli from "./TangledCli.ts";
import {
  formatPipelineLogs,
  mapActor,
  mapChecks,
  mapLabel,
  mapPull,
  mapPullComments,
  mapPullState,
  mapReactions,
  markupText,
  parseCheckId,
  parseRecordUri,
  patchStats,
  TANGLED_REACTIONS,
  type TangledTicketContext,
  ticketNumber,
  viewerReactionUri,
} from "./tangledMappers.ts";
import {
  decodeLabelList,
  decodePipelineList,
  decodeTicketList,
  decodeTicketView,
  type TangledTicket,
  type TangledTicketView,
} from "./tangledSchemas.ts";
import * as TangledTickets from "./TangledTickets.ts";

const isTangledCliError = Schema.is(TangledCli.TangledCliError);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: false,
  search: true,
  reactions: true,
  viewedFiles: "environment",
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: true, comment: true },
  labels: true,
  referenceSigils: ["#"],
};

const UNAVAILABLE_REQUIREMENT = {
  missing: TangledCli.TANGLED_INSTALL_HINT,
  unauthenticated: "Run `tangled auth login <handle>` to authenticate with Tangled.",
};

/** The most rows the CLI lists, and it can only list from the top. */
const MAX_LIST_ROWS = 1_000;
const LIST_TIMEOUT_MS = 60_000;
/** Each row's branch takes a request of its own. */
const HEAD_LOOKUPS = 50;
const HEAD_READS = 4;
const REFERENCE_ROWS = 100;
const REFERENCE_RESULTS = 20;
const PIPELINE_ROWS = 100;
/** The knot merges, and may rebase, before it answers. */
const MERGE_TIMEOUT_MS = 120_000;
/** `pipeline logs` follows a running workflow, so what it printed by then is its log so far. */
const LOG_TIMEOUT_MS = 15_000;

const MERGE_FLAGS: Partial<Record<PullRequestMergeMethod, string>> = {
  merge: "--merge",
  squash: "--squash",
  rebase: "--rebase",
};

type Reference = ProviderRepositoryRef & { readonly number: number };

interface PullQuery {
  readonly state: "open" | "closed" | "merged" | "all";
  readonly query?: string | undefined;
  readonly filters?: PullRequestListFilters | undefined;
}

/** Tangled lists by state alone, so everything else is matched here. */
function matchesList(pull: ProviderChangeRequest, body: string, input: PullQuery): boolean {
  if (input.state !== "all" && pull.state !== input.state) return false;
  const names = new Set(pull.labels.map((label) => label.name.toLowerCase()));
  const holds = (label: string) => names.has(label.trim().toLowerCase());
  if (input.filters?.labels?.some((group) => !group.some(holds))) return false;
  if (input.filters?.excludedLabels?.some(holds)) return false;
  const text = `${pull.title} #${pull.number} ${pull.author?.login ?? ""} ${body}`.toLowerCase();
  return (input.query ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.includes(word));
}

const position = (pull: ProviderChangeRequest) => `${pull.createdAt}~${pull.number}`;

function isPast(pull: ProviderChangeRequest, resumeAfter: string): boolean {
  const [createdAt = "", number] = resumeAfter.split("~");
  return (
    pull.createdAt < createdAt || (pull.createdAt === createdAt && pull.number < Number(number))
  );
}

const newestFirst = (left: ProviderChangeRequest, right: ProviderChangeRequest) =>
  right.createdAt.localeCompare(left.createdAt) || right.number - left.number;

const permissionsFor = (checks: ReadonlyArray<ProviderCheck>): PullRequestViewerPermissions => ({
  // The CLI does not say who may write here, so it is left to refuse.
  actions: CAPABILITIES.actions.filter(
    (action) => action !== "approve-workflows" || blockedPipelines(checks).length > 0,
  ),
  comment: true,
  resolve: false,
  verdicts: [],
  requestReviewers: false,
  labels: true,
  editChangeRequest: true,
});

const isBlocked = (check: ProviderCheck) => check.status === "action-required";

function blockedPipelines(checks: ReadonlyArray<ProviderCheck>): ReadonlyArray<string> {
  return [
    ...new Set(
      checks
        .filter(isBlocked)
        .flatMap((check) => parseCheckId(check.nativeId ?? "")?.pipeline ?? []),
    ),
  ];
}

const mapError = (operation: string, options: { readonly accessHint?: string } = {}) =>
  Effect.mapError((cause: unknown) => {
    const known = isTangledCliError(cause) ? cause : null;
    const reason = known?.reason ?? "failed";
    return new PullRequestProviderError({
      provider: definition.kind,
      operation,
      reason: reason === "unreachable" || reason === "invalid-response" ? "failed" : reason,
      detail: known?.detail ?? "Tangled operation failed.",
      ...(known?.retryAt === undefined ? {} : { retryAt: known.retryAt }),
      ...(options.accessHint !== undefined && reason === "not-found"
        ? { accessHint: options.accessHint }
        : {}),
      cause,
    });
  });

/** Failures of the whole connection, which no single row or check should hide. */
const isConnectionFailure = (error: TangledCli.TangledCliError) =>
  error.reason === "missing-tool" ||
  error.reason === "unauthenticated" ||
  error.reason === "rate-limited";

export const make = Effect.gen(function* () {
  const cli = yield* TangledCli.TangledCli;
  const tickets = yield* TangledTickets.TangledTickets;

  const failure = (
    operation: string,
    cwd: string,
    detail: string,
    reason: TangledCli.TangledCliError["reason"] = "failed",
  ) => new TangledCli.TangledCliError({ operation, cwd, detail, reason });

  const unsupported = (operation: string, what: string) =>
    Effect.fail(
      new PullRequestProviderError({
        provider: definition.kind,
        operation,
        reason: "failed",
        detail: `Tangled does not support ${what}.`,
      }),
    );

  const target = (operation: string, input: ProviderRepositoryRef) => ({
    operation,
    cwd: input.cwd,
    repository: input.repository,
  });

  const write = (
    operation: string,
    input: ProviderRepositoryRef,
    args: ReadonlyArray<string>,
    options: Pick<TangledCli.TangledRunInput, "operands" | "stdin" | "timeoutMs"> = {},
  ) =>
    cli
      .run({ ...target(operation, input), mode: "write", args, ...options })
      .pipe(Effect.asVoid, mapError(operation));

  const readTicket = Effect.fn("TangledPullRequestProvider.readTicket")(function* (
    operation: string,
    input: Reference,
    flags: ReadonlyArray<string>,
  ) {
    const ticket = yield* cli.json(
      { ...target(operation, input), args: ["pull", "view", String(input.number), ...flags] },
      decodeTicketView,
    );
    // The CLI answers with an issue when the number is one.
    if (!ticket.value.targetBranch)
      return yield* failure(
        operation,
        input.cwd,
        `#${input.number} is not a pull request.`,
        "not-found",
      );
    return ticket;
  });

  const readLabels = (operation: string, input: ProviderRepositoryRef) =>
    cli.json({ ...target(operation, input), args: ["label", "list"] }, decodeLabelList);

  const listTickets = (
    operation: string,
    input: ProviderRepositoryRef,
    kind: "pull" | "issue",
    state: string,
    limit: number,
  ) =>
    cli.json(
      {
        ...target(operation, input),
        args: [kind, "list", "--state", state, "--limit", String(limit), "--order", "newest"],
        timeoutMs: LIST_TIMEOUT_MS,
      },
      decodeTicketList,
    );

  /** The issue or pull request of one number, which `pull view` shows either way. */
  const readNamed = (operation: string, input: ProviderRepositoryRef, number: number) =>
    cli
      .json(
        { ...target(operation, input), args: ["pull", "view", String(number), "--no-patch"] },
        decodeTicketView,
      )
      .pipe(
        Effect.catchIf(
          (error) => error.reason === "not-found",
          () => Effect.succeed(null),
        ),
      );

  const pullOf = Effect.fn("TangledPullRequestProvider.pullOf")(function* (
    operation: string,
    input: Reference,
    ticket: TangledTicket,
    context: Partial<TangledTicketContext>,
    head: TangledTickets.TangledHead,
  ) {
    const pull = mapPull(
      ticket,
      { repository: input.repository, labels: [], handles: new Map(), ...context },
      head,
    );
    return (
      pull ??
      (yield* failure(operation, input.cwd, `#${input.number} is not a pull request.`, "not-found"))
    );
  });

  const readChecks = (operation: string, input: ProviderRepositoryRef, sha: string | undefined) =>
    sha === undefined
      ? Effect.succeed<ReadonlyArray<ProviderCheck>>([])
      : cli
          .json(
            {
              ...target(operation, input),
              // A shortened commit matches no pipeline.
              args: ["pipeline", "list", "--revision", sha, "--limit", String(PIPELINE_ROWS)],
            },
            decodePipelineList,
          )
          .pipe(
            Effect.map((pipelines) => mapChecks(pipelines, input.repository)),
            Effect.catchIf(
              (error) => /^set a spindle|spindle has not indexed/iu.test(error.hint ?? ""),
              () => Effect.succeed<ReadonlyArray<ProviderCheck>>([]),
            ),
            // A spindle is a server of its own, and its outage should not hide the pull request.
            Effect.catchIf(
              (error) => /spindle of this repository could not be reached/iu.test(error.hint ?? ""),
              () =>
                Effect.succeed<ReadonlyArray<ProviderCheck>>([
                  {
                    name: "Spindle",
                    status: "pending",
                    description: "The repository's spindle could not be reached.",
                    url: null,
                  },
                ]),
            ),
          );

  const readHeadChecks = Effect.fn("TangledPullRequestProvider.readHeadChecks")(function* (
    operation: string,
    input: Reference,
  ) {
    const ticket = yield* readTicket(operation, input, ["--no-patch"]);
    const headSha = (yield* tickets.readHead(ticket)).patch?.head.oid;
    return { ticket, headSha, checks: yield* readChecks(operation, input, headSha) };
  });

  const patchOf = (operation: string, input: Reference, ticket: TangledTicketView) =>
    ticket.diff
      ? Effect.succeed(ticket.diff.text)
      : Effect.fail(
          failure(operation, input.cwd, `Tangled returned no diff for #${input.number}.`),
        );

  const readPatch = (operation: string, input: Reference) =>
    readTicket(operation, input, []).pipe(
      Effect.flatMap((ticket) => patchOf(operation, input, ticket)),
      mapError(operation),
    );

  const readLog = Effect.fn("TangledPullRequestProvider.readLog")(function* (
    input: ProviderRepositoryRef & { readonly tailLines: number },
    check: ProviderCheckReference,
  ) {
    const operation = "getCheckLogs";
    const answer = (
      log: Pick<ProviderCheckLog, "log" | "truncated" | "detail">,
    ): ProviderCheckLog => ({ name: check.name, url: check.url, ...log });
    const id = parseCheckId(check.nativeId ?? "");
    if (id === null)
      return answer({
        log: null,
        truncated: false,
        detail: "Tangled holds no log for this check.",
      });
    const decoder = new TextDecoder();
    let printed = "";
    const result = yield* cli
      .run({
        ...target(operation, input),
        args: ["pipeline", "logs", "--pipeline", id.pipeline, "--json"],
        operands: [id.workflow],
        timeoutMs: LOG_TIMEOUT_MS,
        outputMode: "truncate",
        onStdoutChunk: (chunk) => {
          printed += decoder.decode(chunk, { stream: true });
        },
      })
      .pipe(
        Effect.map((output) => ({
          text: output.stdout,
          truncated: output.stdoutTruncated,
          detail: null,
        })),
        Effect.catchIf(
          (error) => !isConnectionFailure(error),
          (error) =>
            Effect.succeed({
              text: error.reason === "unreachable" ? printed : "",
              truncated: true,
              detail: error.detail,
            }),
        ),
      );
    const text = formatPipelineLogs(result.text);
    if (text === "")
      return answer({
        log: null,
        truncated: false,
        detail: result.detail ?? "This workflow has not printed anything.",
      });
    const tail = tailLogLines(text, input.tailLines);
    return answer({
      log: tail.log,
      truncated: tail.truncated || result.truncated,
      detail: result.detail === null ? null : "The log was still being written.",
    });
  });

  const provider: PullRequestProviderApi = {
    kind: definition.kind,
    capabilities: CAPABILITIES,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,
    readsPublicHostWithoutCheckout: true,
    getViewer: ({ cwd }) =>
      cli.viewer(cwd).pipe(
        Effect.map((viewer) => viewer.handle),
        mapError("getViewer"),
      ),
    listChangeRequests: Effect.fn("TangledPullRequestProvider.listChangeRequests")(
      function* (input) {
        const operation = "listChangeRequests";
        const none = { items: [], truncated: false, continues: false };
        if (input.involvement === "reviewing") return none;
        const { filters } = input;
        const byLabel = filters?.labels !== undefined || filters?.excludedLabels !== undefined;
        const authors = [
          ...(input.involvement === "authored" ? [input.viewer] : []),
          ...(filters?.author === undefined
            ? []
            : [resolvePullRequestAuthorFilter(filters.author, input.viewer)]),
        ].map((author) => author.toLowerCase());
        const resumeAfter = input.cursor?.resumeAfter;
        const narrowed =
          resumeAfter !== undefined ||
          authors.length > 0 ||
          byLabel ||
          Boolean(input.query?.trim()) ||
          input.state === "merged" ||
          input.state === "closed";
        const rowLimit = narrowed ? MAX_LIST_ROWS : Math.min(input.limit + 1, MAX_LIST_ROWS);
        const labelList = readLabels(operation, input);
        const [rows, labels] = yield* Effect.all(
          [
            listTickets(
              operation,
              input,
              "pull",
              input.state === "merged" ? "closed" : input.state,
              rowLimit,
            ),
            // Unread labels only go missing from a row, unless the list is narrowed by them.
            byLabel ? labelList : labelList.pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 2 },
        );
        const context: TangledTicketContext = {
          repository: input.repository,
          labels,
          handles: new Map(),
        };
        const matching = rows
          .flatMap((ticket) => {
            const pull = mapPull(ticket, context, { patch: null });
            if (pull === null || !matchesList(pull, markupText(ticket.value.body), input))
              return [];
            const login = pull.author?.login.toLowerCase();
            const did = typeof ticket.author === "string" ? ticket.author : ticket.author.did;
            return authors.every((author) => author === login || author === did)
              ? [{ ticket, pull }]
              : [];
          })
          .toSorted((left, right) => newestFirst(left.pull, right.pull))
          .filter(({ pull }) => resumeAfter === undefined || isPast(pull, resumeAfter));
        const delivered = matching.slice(0, input.limit);
        const items = yield* Effect.forEach(
          delivered,
          ({ ticket, pull }, index) =>
            index >= HEAD_LOOKUPS
              ? Effect.succeed(pull)
              : tickets.knownHead(ticket).pipe(
                  Effect.map((head) => mapPull(ticket, context, head) ?? pull),
                  Effect.catchIf(
                    (error) => !isConnectionFailure(error),
                    () => Effect.succeed(pull),
                  ),
                ),
          { concurrency: HEAD_READS },
        );
        const last = items.at(-1);
        const more = matching.length > delivered.length;
        return {
          items,
          truncated: more || rows.length >= rowLimit,
          // Nothing lies past the last row the CLI lists.
          continues: more || rowLimit < MAX_LIST_ROWS,
          ...(last === undefined ? {} : { resumeAfter: position(last) }),
        };
      },
      (effect) =>
        effect.pipe(
          mapError("listChangeRequests", {
            accessHint: "T3 Code reads public Tangled repositories only.",
          }),
        ),
    ),
    getChangeRequestPreview: Effect.fn("TangledPullRequestProvider.getChangeRequestPreview")(
      function* (input) {
        const operation = "getChangeRequestPreview";
        const ticket = yield* readTicket(operation, input, ["--no-patch"]);
        return yield* pullOf(operation, input, ticket, {}, { patch: null, forkRepository: null });
      },
      (effect) => effect.pipe(mapError("getChangeRequestPreview")),
    ),
    getChangeRequestSummary: Effect.fn("TangledPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const operation = "getChangeRequestSummary";
        const ticket = yield* readTicket(operation, input, ["--no-patch"]);
        const head = yield* tickets.readHead(ticket);
        // This read counts no lines.
        const {
          additions: _additions,
          deletions: _deletions,
          ...summary
        } = yield* pullOf(operation, input, ticket, {}, head);
        return { ...summary, ...(head.patch === null ? {} : { headSha: head.patch.head.oid }) };
      },
      (effect) => effect.pipe(mapError("getChangeRequestSummary")),
    ),
    getChangeRequest: Effect.fn("TangledPullRequestProvider.getChangeRequest")(
      function* (input) {
        const operation = "getChangeRequest";
        const [ticket, labels] = yield* Effect.all(
          [
            readTicket(operation, input, []),
            readLabels(operation, input).pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 2 },
        );
        const head = yield* tickets.readHead(ticket);
        const pull = yield* pullOf(operation, input, ticket, { labels }, head);
        const headSha = head.patch?.head.oid;
        const checks = yield* readChecks(operation, input, headSha);
        return {
          ...pull,
          ...patchStats(ticket.diff?.text ?? ""),
          headSha: headSha ?? null,
          body: markupText(ticket.value.body),
          closedAt: pull.closedAt ?? null,
          mergedAt: pull.mergedAt ?? null,
          reviewers: [],
          checks,
          mergeCapabilities: { merge: true, squash: true, rebase: true },
          viewerPermissions: permissionsFor(checks),
          workflowApprovalsRequired: checks.filter(isBlocked).length,
        } satisfies ProviderChangeRequestDetail;
      },
      (effect) => effect.pipe(mapError("getChangeRequest")),
    ),
    getChangeRequestChecks: Effect.fn("TangledPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const { ticket, checks } = yield* readHeadChecks("getChangeRequestChecks", input);
        return {
          state: mapPullState(ticket.state),
          checks,
          workflowApprovalsRequired: checks.filter(isBlocked).length,
        };
      },
      (effect) => effect.pipe(mapError("getChangeRequestChecks")),
    ),
    getChangeRequestWatchFingerprint: Effect.fn(
      "TangledPullRequestProvider.getChangeRequestWatchFingerprint",
    )(
      function* (input) {
        const operation = "getChangeRequestWatchFingerprint";
        const ticket = yield* readTicket(operation, input, ["--comments", "--no-patch"]);
        const headSha = (yield* tickets.readHead(ticket)).patch?.head.oid;
        const checks = yield* readChecks(operation, input, headSha);
        return {
          status: encodeJson([
            ticket.state,
            headSha ?? null,
            checks.map(({ name, status }) => [name, status]).toSorted(),
          ]),
          remarks: encodeJson((ticket.comments ?? []).map((comment) => comment.uri).toSorted()),
          // Tangled reports no mergeability, so nothing else in a detail read can change.
          coversDetail: true,
        };
      },
      (effect) => effect.pipe(mapError("getChangeRequestWatchFingerprint")),
    ),
    getChangeRequestActivity: Effect.fn("TangledPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const operation = "getChangeRequestActivity";
        const [ticket, viewer] = yield* Effect.all(
          [
            readTicket(operation, input, ["--comments", "--no-patch"]),
            cli.viewer(input.cwd).pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 2 },
        );
        const viewerDid = viewer?.did ?? null;
        const { data, handles } = yield* tickets.enrich(operation, ticket.uri, viewerDid).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("could not read Tangled handles and reactions", { error }),
          ),
          Effect.orElseSucceed(() => ({ data: {}, handles: new Map<string, string>() })),
        );
        const { url } = yield* pullOf(
          operation,
          input,
          ticket,
          {},
          {
            patch: null,
            forkRepository: null,
          },
        );
        const reactionsOf = (uri: string) => mapReactions(data, uri, handles, viewerDid);
        const comments = mapPullComments(
          ticket.comments ?? [],
          viewer === null ? handles : new Map([...handles, [viewer.did, viewer.handle]]),
          url,
          reactionsOf,
          viewerDid,
        );
        return {
          author: mapActor(ticket.author, handles),
          reviewers: [],
          comments,
          commentCount: comments.length,
          commentsTruncated: false,
          reviewThreads: [],
          commits: [],
          reactions: reactionsOf(ticket.uri),
        };
      },
      (effect) => effect.pipe(mapError("getChangeRequestActivity")),
    ),
    getViewerPermissions: Effect.fn("TangledPullRequestProvider.getViewerPermissions")(
      function* (input) {
        const { headSha, checks } = yield* readHeadChecks("getViewerPermissions", input);
        return { ...permissionsFor(checks), headSha };
      },
      (effect) => effect.pipe(mapError("getViewerPermissions")),
    ),
    getDiff: (input) =>
      input.commit
        ? unsupported("getDiff", "reading one commit's diff here")
        : readPatch("getDiff", input).pipe(
            Effect.map((patch) => ({ patch, truncated: false, nextCursor: null })),
          ),
    getFileRevisions: (input) =>
      readPatch("getFileRevisions", input).pipe(
        Effect.map((patch) => {
          const revisions = new Map(parseDiffFileRevisions(patch));
          for (const path of input.paths) {
            if (!revisions.has(path)) revisions.set(path, "");
          }
          return { revisions, complete: true };
        }),
      ),
    runAction: Effect.fn("TangledPullRequestProvider.runAction")(function* (input) {
      const operation = "runAction";
      const number = String(input.number);
      switch (input.action) {
        case "merge": {
          const flag = MERGE_FLAGS[input.mergeMethod ?? "merge"];
          if (flag === undefined)
            return yield* unsupported(operation, `the ${input.mergeMethod} merge method`);
          return yield* write(operation, input, ["pull", "merge", number, flag], {
            timeoutMs: MERGE_TIMEOUT_MS,
          });
        }
        case "close":
        case "reopen":
          return yield* write(operation, input, ["pull", input.action, number]);
        case "approve-workflows": {
          const { checks } = yield* readHeadChecks(operation, input).pipe(mapError(operation));
          const pipelines = blockedPipelines(checks);
          if (pipelines.length === 0)
            return yield* failure(
              operation,
              input.cwd,
              "No workflow on this pull request is waiting for approval.",
            ).pipe(mapError(operation));
          return yield* Effect.forEach(
            pipelines,
            (id) => write(operation, input, ["pipeline", "approve", "--pipeline", id]),
            { discard: true },
          );
        }
        default:
          return yield* unsupported(operation, `the ${input.action} action`);
      }
    }),
    getCheckLogs: (input) =>
      Effect.forEach(input.checks, (check) => readLog(input, check), {
        concurrency: HEAD_READS,
      }).pipe(mapError("getCheckLogs")),
    rerunChecks: Effect.fn("TangledPullRequestProvider.rerunChecks")(
      function* (input) {
        const operation = "rerunChecks";
        const ids = input.checks.map((check) => parseCheckId(check.nativeId ?? ""));
        const pipelines = new Set(ids.flatMap((id) => id?.pipeline ?? []));
        // One retry starts one new pipeline, so its workflows go together.
        const failures = new Map<string, string | null>();
        for (const pipeline of pipelines) {
          const workflows = new Set(
            ids.flatMap((id) => (id?.pipeline === pipeline ? [id.workflow] : [])),
          );
          const detail = yield* cli
            .run({
              ...target(operation, input),
              mode: "write",
              args: [
                "pipeline",
                "retry",
                "--pipeline",
                pipeline,
                ...[...workflows].map((workflow) => `--workflow=${workflow}`),
              ],
            })
            .pipe(
              Effect.as(null),
              Effect.catchIf(
                (error) => !isConnectionFailure(error),
                (error) => Effect.succeed(error.detail),
              ),
            );
          failures.set(pipeline, detail);
        }
        return input.checks.map((check, index) => {
          const id = ids[index];
          const detail = id
            ? (failures.get(id.pipeline) ?? null)
            : "Tangled cannot run this check again.";
          return { name: check.name, rerun: detail === null, detail };
        });
      },
      (effect) => effect.pipe(mapError("rerunChecks")),
    ),
    updateChangeRequest: (input) =>
      write(
        "updateChangeRequest",
        input,
        [
          "pull",
          "edit",
          String(input.number),
          ...(input.title === undefined ? [] : [`--title=${input.title}`]),
          ...(input.body === undefined ? [] : ["--body", "-"]),
        ],
        input.body === undefined ? {} : { stdin: input.body },
      ),
    comment: (input) =>
      write("comment", input, ["comment", "create", String(input.number), "--body", "-"], {
        stdin: input.body,
      }),
    updateComment: (input) =>
      write("updateComment", input, ["comment", "edit", "--body", "-"], {
        operands: [input.commentId],
        stdin: input.body,
      }),
    setReaction: Effect.fn("TangledPullRequestProvider.setReaction")(function* (input) {
      const operation = "setReaction";
      const { subjectId } = input;
      if (input.reacted)
        return yield* write(operation, input, [
          "reaction",
          "create",
          TANGLED_REACTIONS[input.content],
          subjectId === undefined ? `--on=${input.number}` : `--on-comment=${subjectId}`,
        ]);
      const record = yield* Effect.gen(function* () {
        const [ticket, viewer] = yield* Effect.all(
          [readTicket(operation, input, ["--no-patch"]), cli.viewer(input.cwd)],
          { concurrency: 2 },
        );
        const { data } = yield* tickets.enrich(operation, ticket.uri, viewer.did);
        const subject =
          subjectId === undefined
            ? ticket.uri
            : Object.keys(data).find((uri) => parseRecordUri(uri)?.rkey === subjectId);
        return subject === undefined ? null : viewerReactionUri(data, subject, input.content);
      }).pipe(mapError(operation));
      // Without a record the reaction is already gone.
      if (record !== null) yield* write(operation, input, ["reaction", "delete", record]);
    }),
    listLabelCandidates: Effect.fn("TangledPullRequestProvider.listLabelCandidates")(
      function* (input) {
        const operation = "listLabelCandidates";
        const [ticket, labels] = yield* Effect.all(
          [readTicket(operation, input, ["--no-patch"]), readLabels(operation, input)],
          { concurrency: 2 },
        );
        const pull = yield* pullOf(
          operation,
          input,
          ticket,
          { labels },
          {
            patch: null,
            forkRepository: null,
          },
        );
        const applied = new Set(pull.labels.map((label) => label.name));
        return {
          candidates: labels.map((label) => ({
            ...mapLabel(label),
            description: label.description || null,
            isApplied: applied.has(label.name),
          })),
          truncated: false,
        };
      },
      (effect) => effect.pipe(mapError("listLabelCandidates")),
    ),
    listRepositoryLabels: (input) =>
      readLabels("listRepositoryLabels", input).pipe(
        Effect.map((labels) => ({ items: labels.map(mapLabel), truncated: false })),
        mapError("listRepositoryLabels"),
      ),
    setLabels: (input) =>
      input.labels.length === 0
        ? Effect.void
        : write(
            "setLabels",
            input,
            [
              "pull",
              "label",
              String(input.number),
              ...(input.applied ? [] : input.labels.map((label) => `--remove=${label}`)),
            ],
            input.applied ? { operands: input.labels } : {},
          ),
    searchRepositoryReferences: Effect.fn("TangledPullRequestProvider.searchRepositoryReferences")(
      function* (input) {
        const operation = "searchRepositoryReferences";
        const query = input.query?.trim().toLowerCase() ?? "";
        const exact = ticketNumber(query);
        const [pulls, issues, named] = yield* Effect.all(
          [
            listTickets(operation, input, "pull", "all", REFERENCE_ROWS),
            listTickets(operation, input, "issue", "all", REFERENCE_ROWS),
            exact === null ? Effect.succeed(null) : readNamed(operation, input, exact),
          ],
          { concurrency: 3 },
        );
        const candidates = new Map<number, PullRequestReferenceCandidate>();
        for (const ticket of [
          ...(named === null ? [] : [named]),
          ...[...pulls, ...issues].toSorted((a, b) =>
            (b.stateUpdatedAt ?? b.value.createdAt).localeCompare(
              a.stateUpdatedAt ?? a.value.createdAt,
            ),
          ),
        ]) {
          const number = ticketNumber(parseRecordUri(ticket.uri)?.rkey ?? "");
          const title = markupText(ticket.value.title);
          if (
            number === null ||
            candidates.has(number) ||
            !(String(number).startsWith(query) || title.toLowerCase().includes(query))
          )
            continue;
          const isPull = Boolean(ticket.value.targetBranch);
          const state = mapPullState(ticket.state);
          candidates.set(number, {
            reference: `#${number}`,
            kind: isPull ? "change-request" : "issue",
            number,
            title,
            state: isPull || state !== "merged" ? state : "closed",
          });
        }
        return {
          items: [...candidates.values()].slice(0, REFERENCE_RESULTS),
          truncated:
            candidates.size > REFERENCE_RESULTS ||
            pulls.length >= REFERENCE_ROWS ||
            issues.length >= REFERENCE_ROWS,
        };
      },
      (effect) => effect.pipe(mapError("searchRepositoryReferences")),
    ),
    submitReview: () => unsupported("submitReview", "reviews with a verdict or line comments"),
    listReviewerCandidates: () => unsupported("listReviewerCandidates", "requested reviewers"),
    setReviewerRequest: () => unsupported("setReviewerRequest", "requested reviewers"),
    replyToThread: () => unsupported("replyToThread", "review threads"),
    setThreadResolution: () => unsupported("setThreadResolution", "review threads"),
  };
  return provider;
});
