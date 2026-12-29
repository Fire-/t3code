import {
  type IssueCapabilities,
  IssueTrackerKind,
  type IssueViewerPermissions,
} from "@t3tools/contracts/issue";
import {
  type IssueScopeTarget,
  type IssueTarget,
  type IssueTrackerApi,
  IssueTrackerError,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { definition, repositoryWebUrl } from "../shared/definition.ts";
import * as TangledCli from "./TangledCli.ts";
import {
  COMPLETED,
  mapIssue,
  mapIssueComments,
  mapLabel,
  mapReactions,
  markupText,
  parseRecordUri,
  repositoryName,
  SETTABLE_ISSUE_STATES,
  type TangledHandles,
  ticketNumber,
  unnamedAccounts,
} from "./tangledMappers.ts";
import {
  decodeCollaboratorList,
  decodeLabelList,
  decodeRepoView,
  decodeTicketList,
  decodeTicketView,
  decodeWriteResult,
  type TangledTicket,
} from "./tangledSchemas.ts";
import * as TangledTickets from "./TangledTickets.ts";

const isTangledCliError = Schema.is(TangledCli.TangledCliError);

const KIND = IssueTrackerKind.make(definition.kind);

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
};

/** The most rows the CLI lists, and it can only list from the top. */
const MAX_LIST_ROWS = 1_000;
const LIST_TIMEOUT_MS = 60_000;

const NO_HANDLES: TangledHandles = new Map();

const mapError = (operation: string) =>
  Effect.mapError((cause: unknown) => {
    const known = isTangledCliError(cause) ? cause : null;
    const reason = known?.reason;
    return new IssueTrackerError({
      tracker: KIND,
      operation,
      reason:
        reason === "missing-tool" ||
        reason === "unauthenticated" ||
        reason === "rate-limited" ||
        reason === "not-found"
          ? reason
          : "failed",
      detail: known?.detail ?? "Tangled operation failed.",
      ...(known?.retryAt === undefined ? {} : { retryAt: known.retryAt }),
      cause,
    });
  });

const assigneeDids = (ticket: TangledTicket) => ticket.value.assignees ?? [];

export const make = Effect.gen(function* () {
  const cli = yield* TangledCli.TangledCli;
  const tickets = yield* TangledTickets.TangledTickets;

  const failure = (
    operation: string,
    cwd: string,
    detail: string,
    reason: TangledCli.TangledCliError["reason"] = "failed",
  ) => new TangledCli.TangledCliError({ operation, cwd, detail, reason });

  const target = (operation: string, input: IssueScopeTarget) => ({
    operation,
    cwd: input.cwd,
    repository: input.scope,
  });

  /** A number, or the record key of an issue from before Tangled numbered them. */
  const issueKey = (operation: string, input: IssueTarget) =>
    /^[a-z0-9]+$/iu.test(input.key)
      ? Effect.succeed(input.key)
      : Effect.fail(
          failure(operation, input.cwd, `Tangled has no issue ${input.key}.`, "not-found"),
        );

  const write = (
    operation: string,
    input: IssueScopeTarget,
    args: ReadonlyArray<string>,
    options: Pick<TangledCli.TangledRunInput, "operands" | "stdin"> = {},
  ) => cli.run({ ...target(operation, input), mode: "write", args, ...options });

  const readIssue = Effect.fn("TangledIssueTracker.readIssue")(function* (
    operation: string,
    input: IssueTarget,
    flags: ReadonlyArray<string> = [],
  ) {
    const key = yield* issueKey(operation, input);
    return yield* cli.json(
      { ...target(operation, input), args: ["issue", "view", key, ...flags] },
      decodeTicketView,
    );
  });

  const readLabels = (operation: string, input: IssueScopeTarget) =>
    cli.json(
      {
        ...target(operation, input),
        args: ["label", "list", "--limit", String(MAX_LIST_ROWS)],
      },
      decodeLabelList,
    );

  const issueOf = (
    operation: string,
    input: IssueTarget,
    issue: TrackerIssueSummary | null,
  ): Effect.Effect<TrackerIssueSummary, TangledCli.TangledCliError> =>
    issue === null
      ? Effect.fail(failure(operation, input.cwd, `#${input.key} is a pull request.`, "not-found"))
      : Effect.succeed(issue);

  const readSummary = Effect.fn("TangledIssueTracker.readSummary")(function* (
    operation: string,
    input: IssueTarget,
  ) {
    const ticket = yield* readIssue(operation, input);
    return yield* issueOf(
      operation,
      input,
      mapIssue(ticket, { repository: input.scope, labels: [], handles: NO_HANDLES }),
    );
  });

  const provider: IssueTrackerApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    getViewer: ({ cwd }) =>
      cli.viewer(cwd).pipe(
        Effect.map((viewer) => viewer.handle),
        mapError("getViewer"),
      ),
    listIssues: Effect.fn("TangledIssueTracker.listIssues")(
      function* (input) {
        const operation = "listIssues";
        const wantedLabels = (input.labels ?? []).map((label) => label.toLowerCase());
        const labelList = readLabels(operation, input);
        const limit = Math.max(1, input.limit);
        const [cursorDate, cursorKey, listedBefore] = input.cursor?.split("~") ?? [];
        const resumeAfter = input.cursor && `${cursorDate}~${cursorKey}`;
        const narrowed =
          input.involvement !== "all" ||
          input.assignee !== undefined ||
          wantedLabels.length > 0 ||
          Boolean(input.query?.trim());
        // One row past the page says whether another follows.
        const pageEnd = (input.cursor ? Number(listedBefore) : 0) + limit + 1;
        let rowLimit = narrowed || !(pageEnd < MAX_LIST_ROWS) ? MAX_LIST_ROWS : pageEnd;
        const readRows = (rowCount: number) =>
          cli.json(
            {
              ...target(operation, input),
              // The CLI orders by creation and filters by state alone.
              args: [
                "issue",
                "list",
                "--state",
                input.state,
                "--limit",
                String(rowCount),
                "--order",
                "newest",
              ],
              timeoutMs: LIST_TIMEOUT_MS,
            },
            decodeTicketList,
          );
        const [firstRows, labels, viewerDid, assigneeDid] = yield* Effect.all(
          [
            readRows(rowLimit),
            // Unread labels only go missing from a row, unless the list is narrowed by them.
            wantedLabels.length > 0 ? labelList : labelList.pipe(Effect.orElseSucceed(() => [])),
            input.involvement === "all"
              ? Effect.succeed(null)
              : cli.viewer(input.cwd).pipe(Effect.map((viewer) => viewer.did)),
            input.assignee === undefined
              ? Effect.succeed(null)
              : tickets.account(input.assignee).pipe(Effect.map((account) => account?.did ?? "")),
          ],
          { concurrency: 4 },
        );
        const words = (input.query ?? "").toLowerCase().split(/\s+/u);
        const isInvolved = (ticket: TangledTicket) => {
          switch (input.involvement) {
            case "all":
              return true;
            case "authored":
              return ticket.author.did === viewerDid;
            case "assigned":
              return viewerDid !== null && assigneeDids(ticket).includes(viewerDid);
            case "mentioned":
              return markupText(ticket.value.body)
                .toLowerCase()
                .includes(`@${input.viewer.toLowerCase()}`);
          }
        };
        const context = { repository: input.scope, labels };
        const sortedBy = (issue: TrackerIssueSummary) =>
          input.sort === "created" ? issue.createdAt : issue.updatedAt;
        const position = (issue: TrackerIssueSummary) => `${sortedBy(issue)}~${issue.key}`;
        const match = (rows: typeof firstRows) =>
          rows
            .flatMap((ticket) => {
              const issue = mapIssue(ticket, { ...context, handles: NO_HANDLES });
              if (
                issue === null ||
                !isInvolved(ticket) ||
                (assigneeDid !== null && !assigneeDids(ticket).includes(assigneeDid))
              )
                return [];
              const carried = new Set(issue.labels.map((label) => label.name.toLowerCase()));
              if (!wantedLabels.every((label) => carried.has(label))) return [];
              const text =
                `${issue.title} ${issue.displayKey} ${issue.author?.login ?? ""} ${markupText(ticket.value.body)}`.toLowerCase();
              return words.every((word) => text.includes(word)) ? [{ ticket, issue }] : [];
            })
            .toSorted((left, right) => position(right.issue).localeCompare(position(left.issue)))
            .filter(({ issue }) => !resumeAfter || position(issue).localeCompare(resumeAfter) < 0);
        let rows = firstRows;
        let matching = match(rows);
        // Issues opened since the last page push this one further down.
        while (matching.length <= limit && rows.length >= rowLimit && rowLimit < MAX_LIST_ROWS) {
          rowLimit = Math.min(rowLimit * 2, MAX_LIST_ROWS);
          rows = yield* readRows(rowLimit);
          matching = match(rows);
        }
        const delivered = matching.slice(0, limit);
        const handles = yield* tickets.handles(
          delivered.flatMap(({ ticket }) => [...unnamedAccounts(ticket)]),
        );
        const last = delivered.at(-1);
        return {
          items: delivered.map(
            ({ ticket, issue }) => mapIssue(ticket, { ...context, handles }) ?? issue,
          ),
          nextCursor:
            last === undefined || matching.length === delivered.length
              ? null
              : `${position(last.issue)}~${rows.length - matching.length + delivered.length}`,
        };
      },
      (effect) => effect.pipe(mapError("listIssues")),
    ),
    getIssueSummaries: Effect.fn("TangledIssueTracker.getIssueSummaries")(
      function* (input) {
        const operation = "getIssueSummaries";
        const issues = yield* Effect.forEach(
          input.keys,
          (key) =>
            readSummary(operation, { ...input, key }).pipe(
              Effect.map((issue) => [issue]),
              Effect.catchIf(
                (error) => error.reason === "not-found",
                () => Effect.succeed([]),
              ),
            ),
          { concurrency: TangledCli.READ_LIMIT },
        );
        return issues.flat();
      },
      (effect) => effect.pipe(mapError("getIssueSummaries")),
    ),
    getIssueLink: (input) =>
      readSummary("getIssueLink", input).pipe(
        Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
        mapError("getIssueLink"),
      ),
    getIssue: Effect.fn("TangledIssueTracker.getIssue")(
      function* (input) {
        const operation = "getIssue";
        const [ticket, labels, viewer] = yield* Effect.all(
          [
            readIssue(operation, input, ["--comments"]),
            readLabels(operation, input).pipe(Effect.orElseSucceed(() => [])),
            cli.viewer(input.cwd).pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 3 },
        );
        const viewerDid = viewer?.did ?? null;
        const { data, handles } = yield* tickets.enrichOrNothing(operation, ticket.uri, viewer);
        const issue = yield* issueOf(
          operation,
          input,
          mapIssue(ticket, { repository: input.scope, labels, handles }),
        );
        const reactionsOf = (uri: string) => mapReactions(data, uri, handles, viewerDid);
        const comments = mapIssueComments(ticket.comments ?? [], handles, issue.url, reactionsOf);
        const signedIn = viewer !== null;
        // The CLI does not say who may write here, so it is left to refuse.
        const viewerPermissions: IssueViewerPermissions = {
          setState: signedIn,
          comment: signedIn,
          edit: signedIn,
          labels: signedIn,
          assignees: signedIn,
        };
        return {
          ...issue,
          commentCount: comments.length,
          body: markupText(ticket.value.body),
          viewer: viewer?.handle ?? null,
          viewerPermissions,
          states:
            issue.state.name === COMPLETED.name
              ? [...SETTABLE_ISSUE_STATES, COMPLETED]
              : SETTABLE_ISSUE_STATES,
          reactions: reactionsOf(ticket.uri),
          comments,
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
        };
      },
      (effect) => effect.pipe(mapError("getIssue")),
    ),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    create: Effect.fn("TangledIssueTracker.create")(
      function* (input) {
        const operation = "create";
        const created = yield* cli.json(
          {
            ...target(operation, input),
            mode: "write",
            args: [
              "issue",
              "create",
              `--title=${input.title}`,
              "--body",
              "-",
              ...input.labels.map((label) => `--label=${label}`),
              ...input.assignees.map((assignee) => `--assign=${assignee}`),
            ],
            stdin: input.body,
          },
          decodeWriteResult,
        );
        const key = parseRecordUri(created.uri)?.rkey;
        if (key === undefined)
          return yield* failure(
            operation,
            input.cwd,
            "Tangled created the issue but did not say where. Refresh the list to find it.",
          );
        return {
          key,
          displayKey: ticketNumber(key) === null ? key : `#${key}`,
          url: `${repositoryWebUrl(input.scope)}/issues/${key}`,
        };
      },
      (effect) => effect.pipe(mapError("create")),
    ),
    comment: Effect.fn("TangledIssueTracker.comment")(
      function* (input) {
        const key = yield* issueKey("comment", input);
        yield* write("comment", input, ["comment", "create", key, "--body", "-"], {
          stdin: input.body,
        });
      },
      (effect) => effect.pipe(mapError("comment")),
    ),
    update: Effect.fn("TangledIssueTracker.update")(
      function* (input) {
        const operation = "update";
        const key = yield* issueKey(operation, input);
        // Names the CLI does not know fail here, before the text changes.
        if (input.labels !== undefined)
          yield* write(operation, input, ["issue", "label", key, "--clear"], {
            operands: input.labels,
          });
        if (input.assignees !== undefined)
          yield* write(operation, input, ["issue", "assign", key, "--clear"], {
            operands: input.assignees,
          });
        if (input.title !== undefined || input.body !== undefined)
          yield* write(
            operation,
            input,
            [
              "issue",
              "edit",
              key,
              ...(input.title === undefined ? [] : [`--title=${input.title}`]),
              ...(input.body === undefined ? [] : ["--body", "-"]),
            ],
            input.body === undefined ? {} : { stdin: input.body },
          ).pipe(
            Effect.asVoid,
            Effect.catchIf(TangledCli.isUnchangedEdit, () => Effect.void),
          );
      },
      (effect) => effect.pipe(mapError("update")),
    ),
    setState: Effect.fn("TangledIssueTracker.setState")(
      function* (input) {
        const operation = "setState";
        const key = yield* issueKey(operation, input);
        const wanted = SETTABLE_ISSUE_STATES.find((state) => state.name === input.state);
        if (wanted === undefined)
          return yield* failure(
            operation,
            input.cwd,
            input.state === COMPLETED.name
              ? "The Tangled CLI can close an issue but not mark it completed."
              : `A Tangled issue has no "${input.state}" state.`,
          );
        yield* write(operation, input, [
          "issue",
          wanted.category === "open" ? "reopen" : "close",
          key,
        ]);
      },
      (effect) => effect.pipe(mapError("setState")),
    ),
    setReaction: Effect.fn("TangledIssueTracker.setReaction")(
      function* (input) {
        const operation = "setReaction";
        yield* tickets.setReaction({
          ...target(operation, input),
          kind: "issue",
          key: yield* issueKey(operation, input),
          subjectId: input.subjectId,
          content: input.content,
          reacted: input.reacted,
        });
      },
      (effect) => effect.pipe(mapError("setReaction")),
    ),
    listCandidates: Effect.fn("TangledIssueTracker.listCandidates")(
      function* (input) {
        const operation = "listCandidates";
        const [labels, repo, collaborators] = yield* Effect.all(
          [
            readLabels(operation, input),
            cli.json({ ...target(operation, input), args: ["repo", "view"] }, decodeRepoView),
            cli.json(
              {
                ...target(operation, input),
                args: ["repo", "collaborator", "list", "--limit", String(MAX_LIST_ROWS)],
              },
              decodeCollaboratorList,
            ),
          ],
          { concurrency: 3 },
        );
        const dids = [
          ...new Set([
            ...(repo.owner ? [repo.owner] : []),
            ...collaborators.map(({ subject }) => subject),
          ]),
        ];
        const handles = yield* tickets.handles(dids);
        const owner = repositoryName(repo)?.split("/")[0];
        return {
          labels: labels.map((label) => ({
            ...mapLabel(label),
            description: null,
          })),
          assignees: dids.map((did) => {
            const login = (did === repo.owner ? owner : undefined) ?? handles.get(did) ?? did;
            return { id: did, login, name: null, avatarUrl: null };
          }),
          truncated: collaborators.length >= MAX_LIST_ROWS,
        };
      },
      (effect) => effect.pipe(mapError("listCandidates")),
    ),
  };
  return provider;
});
