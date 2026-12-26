import { type ChangeRequest, SourceControlProviderError } from "@t3tools/contracts/sourceControl";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import {
  combinedAuthOutput,
  firstSafeAuthLine,
  providerAuth,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import type { ProviderChangeRequest } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import {
  definition,
  parsePullRequestUrl,
  repositoryWebUrl,
  TANGLED_PUBLIC_HOST,
  tangledRepository,
} from "../shared/definition.ts";
import * as TangledChangeRequestTemplate from "./tangledChangeRequestTemplate.ts";
import * as TangledCli from "./TangledCli.ts";
import {
  mapPull,
  parseRecordUri,
  patchFork,
  repositoryName,
  ticketNumber,
} from "./tangledMappers.ts";
import {
  AuthStatusList,
  decodeRepoCreated,
  decodeRepoView,
  decodeTicketList,
  decodeTicketView,
  decodeWriteResult,
  type TangledTicket,
} from "./tangledSchemas.ts";
import * as TangledTickets from "./TangledTickets.ts";

const isTangledCliError = Schema.is(TangledCli.TangledCliError);
const decodeLogins = Schema.decodeUnknownOption(Schema.fromJsonString(AuthStatusList));

const SIGN_IN_DETAIL = "Run `tangled auth login <handle>` to authenticate with Tangled.";
/** Finding a branch reads each pull request's head, so only the newest are searched. */
const BRANCH_SEARCH_LIMIT = 100;
/** The CLI reads every open pull request's branch before it opens another. */
const CREATE_TIMEOUT_MS = 120_000;
/** For the appview to learn of a push or a write, which takes it a moment. */
const APPVIEW_CATCH_UP = { times: 3, schedule: Schedule.spaced("3 seconds") };

export function parseTangledAuth(input: SourceControlAuthProbeInput) {
  const host = TANGLED_PUBLIC_HOST;
  const logins = decodeLogins(input.stdout);
  if (Option.isNone(logins)) {
    const output = combinedAuthOutput(input);
    return TangledCli.classifyTangledFailure(input.stderr, input.exitCode).reason ===
      "unauthenticated"
      ? providerAuth({ status: "unauthenticated", host, detail: SIGN_IN_DETAIL })
      : providerAuth({
          status: "unknown",
          host,
          detail: firstSafeAuthLine(output) ?? "Could not read Tangled authentication status.",
        });
  }
  const login = TangledCli.currentLogin(logins.value);
  if (login === undefined)
    return providerAuth({ status: "unauthenticated", host, detail: SIGN_IN_DETAIL });
  const account = login.handle;
  switch (login.status) {
    case "valid":
      return providerAuth({ status: "authenticated", host, account });
    case "deactivated":
      return providerAuth({
        status: "unauthenticated",
        host,
        account,
        detail: "This Tangled account is deactivated.",
      });
    case "revoked":
    case "expired":
    case "invalid":
      return providerAuth({
        status: "unauthenticated",
        host,
        account,
        detail: `The Tangled session is ${login.status}. ${SIGN_IN_DETAIL}`,
      });
    default:
      return providerAuth({
        status: "unknown",
        host,
        account,
        detail: "Could not reach the account's server to verify the Tangled session.",
      });
  }
}

export const discovery = {
  type: "cli",
  kind: definition.kind,
  label: definition.label,
  executable: TangledCli.TANGLED_COMMAND,
  versionArgs: ["--version"],
  authArgs: ["auth", "status", "--template", "json"],
  probeEnv: () => ({ ...TangledCli.TANGLED_HEADLESS_ENV }),
  parseAuth: parseTangledAuth,
  installHint: TangledCli.TANGLED_INSTALL_HINT,
} satisfies SourceControlCliDiscoverySpec;

const cloneUrls = (repository: string) => ({
  nameWithOwner: repository,
  url: repositoryWebUrl(repository),
  sshUrl: `git@${TANGLED_PUBLIC_HOST}:${repository}`,
});

function toChangeRequest(
  pull: ProviderChangeRequest,
  head: TangledTickets.TangledHead,
  isCrossRepository: boolean,
): ChangeRequest {
  const headRepository = pull.headRepositoryNameWithOwner;
  return {
    provider: definition.kind,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    baseRefName: pull.baseBranch,
    headRefName: pull.headBranch,
    ...(head.patch === null ? {} : { headSha: head.patch.head.oid }),
    state: pull.state,
    updatedAt: Option.some(DateTime.makeUnsafe(pull.updatedAt)),
    isCrossRepository,
    headRepositoryNameWithOwner: headRepository,
    headRepositoryOwnerLogin: headRepository?.split("/")[0] ?? null,
  };
}

const mapError = (operation: string, cwd: string) =>
  Effect.mapError((cause: unknown) => {
    const known = isTangledCliError(cause) ? cause : null;
    const reason = known?.reason === "invalid-response" ? "invalid" : known?.reason;
    return new SourceControlProviderError({
      provider: definition.kind,
      operation,
      cwd,
      command: TangledCli.TANGLED_COMMAND,
      ...(reason === undefined ||
      reason === "failed" ||
      reason === "partial-write" ||
      reason === "unconfirmed-write"
        ? {}
        : { reason }),
      detail: known?.detail ?? "Tangled operation failed.",
      cause,
    });
  });

export const make = Effect.gen(function* () {
  const cli = yield* TangledCli.TangledCli;
  const tickets = yield* TangledTickets.TangledTickets;
  const fileSystem = yield* FileSystem.FileSystem;
  const { git } = yield* SourceControlHost.SourceControlHost;

  const failure = (
    operation: string,
    cwd: string,
    detail: string,
    options: {
      readonly reason?: TangledCli.TangledCliError["reason"];
      readonly cause?: unknown;
    } = {},
  ) =>
    new TangledCli.TangledCliError({
      operation,
      cwd,
      detail,
      reason: options.reason ?? "failed",
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });

  const viewRepository = (operation: string, cwd: string, repository: string) =>
    cli.json({ operation, cwd, repository, args: ["repo", "view"] }, decodeRepoView);

  const changeRequest = (
    repository: string,
    ticket: TangledTicket,
    head: TangledTickets.TangledHead,
  ) => {
    const pull = mapPull(ticket, { repository, labels: [], handles: new Map() }, head);
    return pull && toChangeRequest(pull, head, patchFork(ticket, head.patch) !== null);
  };

  const getPull = Effect.fn("TangledSourceControlProvider.getPull")(function* (
    operation: string,
    input: TangledTickets.TangledRepositoryInput & { readonly reference: string },
  ) {
    const reference = input.reference.trim();
    const link = parsePullRequestUrl(reference);
    const number = link?.number ?? /^#?([1-9]\d*)$/u.exec(reference)?.[1];
    if (number === undefined)
      return yield* failure(
        operation,
        input.cwd,
        "A Tangled pull request is a number or a tangled.org pull request URL.",
      );
    const repository = yield* tickets.resolveRepository(
      operation,
      link ? { cwd: input.cwd, repository: link.repository } : input,
    );
    const ticket = yield* cli.json(
      {
        operation,
        cwd: input.cwd,
        repository,
        args: ["pull", "view", String(number), "--no-patch"],
      },
      decodeTicketView,
    );
    const head = yield* tickets.readHead(ticket);
    const change = changeRequest(repository, ticket, head);
    if (change === null)
      return yield* failure(operation, input.cwd, `#${number} is not a pull request.`, {
        reason: "not-found",
      });
    return { change, repository, hasBranch: Boolean(head.patch?.source?.branch) };
  });

  /** Matches the branch before anything else, since each other part of a row takes a read of its own. */
  const findByBranch = Effect.fn("TangledSourceControlProvider.findByBranch")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repository: string;
    readonly branch: string;
    readonly state: "open" | "closed" | "merged" | "all";
    readonly limit: number;
    readonly matches: (change: ChangeRequest) => boolean;
  }) {
    const { operation, cwd, repository, branch, state } = input;
    const rows = yield* cli.json(
      {
        operation,
        cwd,
        repository,
        args: [
          "pull",
          "list",
          "--state",
          state === "merged" ? "closed" : state,
          "--limit",
          String(BRANCH_SEARCH_LIMIT),
          "--order",
          "newest",
        ],
      },
      decodeTicketList,
    );
    const unread: Array<TangledCli.TangledCliError> = [];
    const orUnread = <A>(read: Effect.Effect<A, TangledCli.TangledCliError>) =>
      read.pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => !TangledCli.isHostFailure(error),
          (error) =>
            Effect.sync(() => {
              unread.push(error);
              return Option.none<A>();
            }),
        ),
      );
    const candidates = yield* Effect.filter(
      rows,
      (ticket) =>
        orUnread(tickets.knownPatch(ticket)).pipe(
          Effect.map((patch) => Option.getOrNull(patch)?.source?.branch === branch),
        ),
      { concurrency: TangledCli.READ_LIMIT },
    );
    const results: Array<ChangeRequest> = [];
    for (const ticket of candidates) {
      if (results.length >= input.limit) break;
      const head = Option.getOrNull(yield* orUnread(tickets.readHead(ticket)));
      const change = head && changeRequest(repository, ticket, head);
      if (
        change?.headRefName === branch &&
        (state === "all" || change.state === state) &&
        input.matches(change)
      )
        results.push(change);
    }
    // An unread row may be the branch's own, and "none" would invite a second pull request.
    const [first] = unread;
    if (results.length === 0 && first !== undefined)
      return yield* failure(
        operation,
        cwd,
        `Could not tell whether \`${branch}\` has a pull request, because ${unread.length} of the newest ${rows.length} could not be read: ${first.detail}`,
        { cause: first },
      );
    return results;
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: definition.kind,
    repositoryNameFromRemoteUrl: TangledTickets.repositoryFromRemote,
    // A search reads every candidate's fork anyway, and the caller checks owners.
    headBranchProbe: ({ headSelectors }) => ({
      headSelectors: [
        ...new Set(
          headSelectors.map((headSelector) => SourceControlProvider.sourceBranch({ headSelector })),
        ),
      ],
      limit: BRANCH_SEARCH_LIMIT,
    }),
    readChangeRequestTemplate: Effect.fn("TangledSourceControlProvider.readChangeRequestTemplate")(
      function ({ cwd, treeish }) {
        return TangledChangeRequestTemplate.detect(cwd, treeish, git.execute);
      },
    ),
    listChangeRequests: Effect.fn("TangledSourceControlProvider.listChangeRequests")(
      function* (input) {
        const operation = "listChangeRequests";
        const repository = yield* tickets.resolveRepository(operation, {
          cwd: input.cwd,
          ...(input.context === undefined ? {} : { context: input.context }),
        });
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const repositoryName = source?.repository?.toLowerCase();
        const owner = source?.owner?.toLowerCase();
        return yield* findByBranch({
          operation,
          cwd: input.cwd,
          repository,
          branch: SourceControlProvider.sourceBranch(input),
          state: input.state,
          limit: input.limit ?? 20,
          matches: (change) =>
            (!repositoryName ||
              change.headRepositoryNameWithOwner?.toLowerCase() === repositoryName) &&
            (!owner || change.headRepositoryOwnerLogin?.toLowerCase() === owner),
        });
      },
      (effect, input) => effect.pipe(mapError("listChangeRequests", input.cwd)),
    ),
    getChangeRequest: Effect.fn("TangledSourceControlProvider.getChangeRequest")(
      function* (input) {
        return (yield* getPull("getChangeRequest", input)).change;
      },
      (effect, input) => effect.pipe(mapError("getChangeRequest", input.cwd)),
    ),
    createsDraftChangeRequests: false,
    createChangeRequest: Effect.fn("TangledSourceControlProvider.createChangeRequest")(
      function* (input) {
        const operation = "createChangeRequest";
        const { cwd } = input;
        const repository = yield* tickets.resolveRepository(operation, {
          cwd,
          ...(input.context === undefined ? {} : { context: input.context }),
          ...(input.target?.repository ? { repository: input.target.repository } : {}),
        });
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const branch = SourceControlProvider.sourceBranch(input);
        const [owner = "", name = ""] = repository.split("/");
        const sourceRepository =
          source?.repository ?? (source?.owner ? `${source.owner}/${name}` : repository);
        if (sourceRepository.toLowerCase() !== repository.toLowerCase()) {
          // One owner can be written as a handle or a DID.
          const [from, into] = yield* Effect.all(
            [
              viewRepository(operation, cwd, sourceRepository),
              viewRepository(operation, cwd, repository),
            ],
            { concurrency: 2 },
          );
          if (from.did !== into.did)
            return yield* failure(
              operation,
              cwd,
              `The Tangled CLI cannot open a pull request from a fork. Push \`${branch}\` to ${repository}, or open the pull request on tangled.org.`,
            );
        }
        const body = yield* fileSystem
          .readFileString(input.bodyFile)
          .pipe(
            Effect.mapError((cause) =>
              failure(operation, cwd, "Could not read the pull request description.", { cause }),
            ),
          );
        const base = input.target?.refName ?? input.baseRefName;
        /** What the CLI may have opened before it stopped answering. */
        const findOpened = (error: TangledCli.TangledCliError) =>
          findByBranch({
            operation,
            cwd,
            repository,
            branch,
            state: "open",
            limit: 1,
            matches: (change) => !change.isCrossRepository && change.baseRefName === base,
          }).pipe(
            Effect.orElseSucceed(() => []),
            Effect.flatMap(([opened]) =>
              opened === undefined ? Effect.fail(error) : Effect.succeed(opened),
            ),
            Effect.retry(APPVIEW_CATCH_UP),
          );
        const created = yield* cli
          .json(
            {
              operation,
              cwd,
              repository,
              mode: "write",
              args: [
                "pull",
                "create",
                "--from",
                branch,
                "--to",
                base,
                `--title=${input.title}`,
                "--body",
                "-",
              ],
              stdin: body,
              timeoutMs: CREATE_TIMEOUT_MS,
            },
            decodeWriteResult,
          )
          .pipe(
            // The CLI compares the branches before it writes anything.
            Effect.retry({ ...APPVIEW_CATCH_UP, while: TangledCli.isUnseenCommit }),
            Effect.catchIf((error) => error.reason === "unconfirmed-write", findOpened),
          );
        if ("provider" in created) return created;
        const number = ticketNumber(parseRecordUri(created.uri)?.rkey ?? "");
        if (number === null) return;
        return {
          provider: definition.kind,
          number,
          title: input.title,
          url: `${repositoryWebUrl(repository)}/pulls/${number}`,
          baseRefName: base,
          headRefName: branch,
          state: "open" as const,
          updatedAt: Option.none(),
          isCrossRepository: false,
          headRepositoryNameWithOwner: repository,
          headRepositoryOwnerLogin: owner,
        };
      },
      (effect, input) => effect.pipe(mapError("createChangeRequest", input.cwd)),
    ),
    getRepositoryCloneUrls: Effect.fn("TangledSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const operation = "getRepositoryCloneUrls";
        const repository = yield* tickets.resolveRepository(operation, input);
        const view = yield* viewRepository(operation, input.cwd, repository).pipe(
          Effect.mapError((error) =>
            error.reason === "not-found"
              ? new TangledCli.TangledCliError({
                  ...error,
                  userFacingDetail: SourceControlProvider.repositoryNotFoundDetail(repository),
                })
              : error,
          ),
        );
        return cloneUrls(repositoryName(view) ?? repository);
      },
      (effect, input) => effect.pipe(mapError("getRepositoryCloneUrls", input.cwd)),
    ),
    createRepository: Effect.fn("TangledSourceControlProvider.createRepository")(
      function* (input) {
        const operation = "createRepository";
        const { cwd } = input;
        const repository = tangledRepository(input.repository.trim());
        if (repository === null)
          return yield* failure(operation, cwd, "A Tangled repository is named owner/name.");
        const [owner = "", name = ""] = repository.split("/");
        const viewer = yield* cli.viewer(cwd);
        // The CLI takes a name alone and always creates it under the signed-in account.
        if (owner !== viewer.did && owner.toLowerCase() !== viewer.handle.toLowerCase())
          return yield* failure(
            operation,
            cwd,
            `Tangled creates repositories under the signed-in account, ${viewer.handle}. Use ${viewer.handle}/${name}.`,
          );
        const created = yield* cli.json(
          {
            operation,
            cwd,
            mode: "write",
            args: ["repo", "create", "--visibility", input.visibility],
            operands: [name],
          },
          decodeRepoCreated,
        );
        return cloneUrls(`${owner}/${created.name}`);
      },
      (effect, input) => effect.pipe(mapError("createRepository", input.cwd)),
    ),
    getDefaultBranch: Effect.fn("TangledSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const operation = "getDefaultBranch";
        const repository = yield* tickets.resolveRepository(operation, input);
        return (yield* viewRepository(operation, input.cwd, repository)).defaultBranch || null;
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),
    checkoutChangeRequest: Effect.fn("TangledSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const operation = "checkoutChangeRequest";
        const { cwd } = input;
        const { change, hasBranch } = yield* getPull(operation, input);
        if (!hasBranch)
          return yield* failure(
            operation,
            cwd,
            `#${change.number} was made from a patch, so it has no branch to check out.`,
          );
        const source = change.headRepositoryNameWithOwner;
        if (!source)
          return yield* failure(
            operation,
            cwd,
            `The fork #${change.number} comes from could not be read.`,
          );
        const remoteUrl = input.context?.remoteUrl;
        const remoteRepository =
          input.context &&
          (yield* tickets
            .resolveRepository(operation, { cwd, context: input.context })
            .pipe(Effect.orElseSucceed(() => null)));
        const urls = cloneUrls(source);
        const branch = change.headRefName;
        const localBranch = change.isCrossRepository ? `pr-${change.number}/${branch}` : branch;
        yield* Effect.gen(function* () {
          const remoteName =
            input.context && remoteRepository?.toLowerCase() === source.toLowerCase()
              ? input.context.remoteName
              : yield* git.ensureRemote({
                  cwd,
                  preferredName: "tangled",
                  url: remoteUrl && isSshRemoteUrl(remoteUrl) ? urls.sshUrl : urls.url,
                });
          const remoteBranch = { cwd, remoteName, remoteBranch: branch };
          const branches = yield* git.listLocalBranchNames(cwd);
          if (input.force !== true && !branches.includes(localBranch))
            yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch });
          else yield* git.fetchRemoteTrackingBranch(remoteBranch);
          if (input.force === true)
            yield* git.execute({
              operation: "TangledSourceControlProvider.checkoutChangeRequest",
              cwd,
              // The upstream is recorded next, through the host's serialized config write.
              args: [
                "checkout",
                "--no-track",
                "-B",
                localBranch,
                `refs/remotes/${remoteName}/${branch}`,
                "--",
              ],
            });
          yield* git.setBranchUpstream({ ...remoteBranch, branch: localBranch });
          yield* Effect.scoped(git.switchRef({ cwd, refName: localBranch }));
        }).pipe(
          Effect.mapError((cause) =>
            failure(
              operation,
              cwd,
              change.state === "open"
                ? "Could not check out the Tangled pull request."
                : `Could not check out the Tangled pull request. Its branch \`${branch}\` may have been deleted.`,
              { cause },
            ),
          ),
        );
      },
      (effect, input) => effect.pipe(mapError("checkoutChangeRequest", input.cwd)),
    ),
  });
});
