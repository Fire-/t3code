import type { PullRequestReactionContent } from "@t3tools/contracts/pullRequest";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  repositoryPathFromRemoteUrl,
  type SourceControlProviderContext,
} from "@t3tools/source-control-core/server/SourceControlProvider";
import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";

import { definition, repositoryDid, tangledRepository } from "../shared/definition.ts";
import * as TangledCli from "./TangledCli.ts";
import {
  enrichedHandles,
  INVALID_HANDLE,
  mapReactions,
  MINI_DOC_TYPE,
  parseRecordUri,
  patchFork,
  REACTIONS_SOURCE,
  REACTIONS_TYPE,
  repositoryName,
  TANGLED_REACTIONS,
  type TangledHandles,
  viewerReactionUri,
} from "./tangledMappers.ts";
import {
  decodeEnrichedResponse,
  decodeMiniDoc,
  decodePatchList,
  decodeRepoView,
  decodeTicketView,
  type TangledEnrichment,
  type TangledPatch,
  type TangledTicket,
} from "./tangledSchemas.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const HEAD_CAPACITY = 2_000;
const NAME_CAPACITY = 200;
const HEAD_TTL = Duration.minutes(5);
/** Nothing resubmits or reopens a merged pull request. */
const MERGED_HEAD_TTL = Duration.days(1);
const NAME_TTL = Duration.minutes(10);
const ACCOUNT_CAPACITY = 2_000;
const ACCOUNT_TTL = Duration.hours(1);
const COMMENT_PAGE_SIZE = 100;
/** Older comments keep their authors' DIDs and show no reactions. */
const COMMENT_PAGES = 5;

const headKey = (ticket: TangledTicket) => `${ticket.state}\n${ticket.uri}`;

export interface TangledReactionInput {
  readonly operation: string;
  readonly cwd: string;
  /** `owner/name`. */
  readonly repository: string;
  readonly kind: "issue" | "pull";
  readonly key: string;
  /** A comment's record key. Absent for the ticket itself. */
  readonly subjectId: string | undefined;
  readonly content: PullRequestReactionContent;
  readonly reacted: boolean;
}

/** Who the accounts around a ticket are, and what was reacted to it and its comments. */
export interface TangledEnriched {
  readonly data: TangledEnrichment;
  readonly handles: TangledHandles;
  /** The URIs of the comments read, with or without reactions. */
  readonly comments: ReadonlyArray<string>;
}
export interface TangledRepositoryInput {
  readonly cwd: string;
  readonly context?: SourceControlProviderContext;
  /** `owner/name`, a repository URL, or a repository's own DID. */
  readonly repository?: string;
}

/** What a pull request was last submitted with, which its own record leaves out. */
export interface TangledHead {
  readonly patch: TangledPatch | null;
  /** `owner/name` of the fork it comes from. Null when it is no fork or the fork is unreadable. */
  readonly forkRepository: string | null;
}

/** `owner/name` of a Tangled remote or repository URL. */
export function repositoryFromRemote(url: string): string | null {
  const path =
    recognizeRemoteWith(definition, url) === null ? null : repositoryPathFromRemoteUrl(url);
  return path === null ? null : tangledRepository(path);
}

export class TangledTickets extends Context.Service<
  TangledTickets,
  {
    /** The named repository, or the one the checkout's remote is. */
    readonly resolveRepository: (
      operation: string,
      input: TangledRepositoryInput,
    ) => Effect.Effect<string, TangledCli.TangledCliError>;
    /** Read now, for a pull request someone is about to act on. */
    readonly readHead: (
      ticket: TangledTicket,
    ) => Effect.Effect<TangledHead, TangledCli.TangledCliError>;
    /** Held for a few minutes, since the CLI reads each pull request's head on its own. */
    readonly knownHead: (
      ticket: TangledTicket,
    ) => Effect.Effect<TangledHead, TangledCli.TangledCliError>;
    /** `knownHead` without its fork, which takes another read to name. */
    readonly knownPatch: (
      ticket: TangledTicket,
    ) => Effect.Effect<TangledPatch | null, TangledCli.TangledCliError>;
    /** What the CLI's own reads leave out of a ticket. Only a signed-in `viewerDid` finds its reactions. */
    readonly enrich: (
      operation: string,
      ticketUri: string,
      viewerDid: string | null,
    ) => Effect.Effect<TangledEnriched, TangledCli.TangledCliError>;
    /** `enrich`, or nothing when it cannot be read, since a conversation reads without it. */
    readonly enrichOrNothing: (
      operation: string,
      ticketUri: string,
      viewer: TangledCli.TangledViewer | null,
    ) => Effect.Effect<TangledEnriched>;
    /** The account of a handle or DID, or null when there is none. */
    readonly account: (
      identifier: string,
    ) => Effect.Effect<TangledCli.TangledViewer | null, TangledCli.TangledCliError>;
    /** The handles of these accounts, without those that could not be read. */
    readonly handles: (dids: ReadonlyArray<string>) => Effect.Effect<TangledHandles>;
    readonly setReaction: (
      input: TangledReactionInput,
    ) => Effect.Effect<void, TangledCli.TangledCliError>;
  }
>()("@t3tools/source-control-tangled/server/TangledTickets") {}

const make = Effect.gen(function* () {
  const cli = yield* TangledCli.TangledCli;
  const { git } = yield* SourceControlHost.SourceControlHost;
  // These reads name their record in full, so one answer serves every checkout.
  const cwd = yield* HostProcess.HomeDirectory;

  const patches = yield* Cache.makeWith(
    (key: string) =>
      cli
        .api(
          {
            operation: "readHead",
            cwd,
            nsid: "org.tangled.temp.review.listPatches",
            fields: { ticket: key.slice(key.lastIndexOf("\n") + 1), order: "desc", limit: "1" },
          },
          decodePatchList,
        )
        .pipe(
          Effect.map(({ items }) => items[0]?.value ?? null),
          Effect.catchIf(
            (error) => error.reason === "not-found",
            () => Effect.succeed(null),
          ),
        ),
    {
      capacity: HEAD_CAPACITY,
      timeToLive: (exit, key) =>
        !Exit.isSuccess(exit)
          ? Duration.zero
          : key.startsWith("completed\n")
            ? MERGED_HEAD_TTL
            : HEAD_TTL,
      requireServicesAt: "lookup",
    },
  );
  /** `owner/name` by the repository's DID. */
  const repositoryNames = yield* Cache.makeWith(
    (did: string) =>
      cli
        .json(
          { operation: "readRepositoryName", cwd, repository: did, args: ["repo", "view"] },
          decodeRepoView,
        )
        .pipe(Effect.map(repositoryName)),
    {
      capacity: NAME_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? NAME_TTL : Duration.zero),
      requireServicesAt: "lookup",
    },
  );

  const withFork = Effect.fn("TangledTickets.withFork")(function* (
    ticket: TangledTicket,
    patch: TangledPatch | null,
  ) {
    const fork = patchFork(ticket, patch);
    return {
      patch,
      forkRepository:
        fork === null
          ? null
          : yield* Cache.get(repositoryNames, fork).pipe(Effect.orElseSucceed(() => null)),
    };
  });

  const checkoutRemote = (path: string) =>
    git.resolvePrimaryRemoteName(path).pipe(
      Effect.flatMap((remote) => git.readConfigValue(path, `remote.${remote}.url`)),
      Effect.orElseSucceed(() => null),
    );

  const enrich = Effect.fn("TangledTickets.enrich")(function* (
    operation: string,
    ticketUri: string,
    viewerDid: string | null,
  ) {
    const post = (xrpc: string, params: object, sources: ReadonlyArray<object>) =>
      cli.api(
        {
          operation,
          cwd,
          nsid: "org.tangled.query.enrichResponse",
          method: "post",
          fields: {
            xrpc,
            params: encodeJson(params),
            enrich: encodeJson(sources),
            ...(viewerDid === null ? {} : { viewer: viewerDid }),
          },
        },
        decodeEnrichedResponse,
      );
    const reactionsOn = (target: string) => ({
      source: REACTIONS_SOURCE,
      type: REACTIONS_TYPE,
      targets: [target],
    });
    const commentPage = (cursor: string | null) =>
      post(
        "org.tangled.feed.listComments",
        {
          subject: ticketUri,
          order: "desc",
          limit: COMMENT_PAGE_SIZE,
          ...(cursor === null ? {} : { cursor }),
        },
        [
          {
            source: "org.tangled.feed.comment:.repo",
            type: MINI_DOC_TYPE,
            targets: ["items[].uri", "items[].editor"],
          },
          reactionsOn("items[].uri"),
        ],
      );
    const [ticket, newest] = yield* Effect.all(
      [
        post("org.tangled.track.getTicketView", { uri: ticketUri }, [
          {
            source: "org.tangled.track.ticket:.repo",
            type: MINI_DOC_TYPE,
            targets: ["assignees[]"],
          },
          reactionsOn("uri"),
        ]),
        commentPage(null),
      ],
      { concurrency: 2 },
    );
    const responses = [ticket, newest];
    let cursor = newest.output?.cursor;
    while (cursor && responses.length <= COMMENT_PAGES) {
      const page: typeof newest = yield* commentPage(cursor);
      responses.push(page);
      cursor = page.output?.cursor;
    }
    const data = responses.map((response) => response.data ?? {});
    return {
      data: Object.assign({}, ...data) as TangledEnrichment,
      handles: new Map(data.flatMap((page) => [...enrichedHandles(page)])),
      comments: responses.flatMap(({ output }) => output?.items?.map(({ uri }) => uri) ?? []),
    };
  });

  const accounts = yield* Cache.makeWith(
    (identifier: string) =>
      cli
        .api(
          {
            operation: "readAccount",
            cwd,
            nsid: MINI_DOC_TYPE,
            fields: { identifier },
          },
          decodeMiniDoc,
        )
        .pipe(
          Effect.catchIf(
            (error) => error.reason === "not-found",
            () => Effect.succeed(null),
          ),
        ),
    {
      capacity: ACCOUNT_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? ACCOUNT_TTL : Duration.zero),
      requireServicesAt: "lookup",
    },
  );

  const setReaction = Effect.fn("TangledTickets.setReaction")(function* (
    input: TangledReactionInput,
  ) {
    const { kind, key, subjectId, content, reacted, ...target } = input;
    const write = (args: ReadonlyArray<string>) =>
      cli.run({ ...target, mode: "write", args }).pipe(Effect.asVoid);
    if (reacted)
      return yield* write([
        "reaction",
        "create",
        TANGLED_REACTIONS[content],
        subjectId === undefined ? `--on=${key}` : `--on-comment=${subjectId}`,
      ]);
    const [ticket, viewer] = yield* Effect.all(
      [
        cli.json(
          { ...target, args: [kind, "view", key, ...(kind === "pull" ? ["--no-patch"] : [])] },
          decodeTicketView,
        ),
        cli.viewer(input.cwd),
      ],
      { concurrency: 2 },
    );
    const { data, comments } = yield* enrich(input.operation, ticket.uri, viewer.did);
    const subject =
      subjectId === undefined
        ? ticket.uri
        : comments.find((uri) => parseRecordUri(uri)?.rkey === subjectId);
    if (subject === undefined)
      return yield* new TangledCli.TangledCliError({
        operation: input.operation,
        cwd: input.cwd,
        reason: "not-found",
        detail: "Tangled did not list this comment, so its reaction was not removed.",
      });
    const record = viewerReactionUri(data, subject, content);
    if (record !== null) return yield* write(["reaction", "delete", record]);
    const remains = mapReactions(data, subject, new Map(), viewer.did).some(
      (reaction) => reaction.content === content && reaction.viewerHasReacted,
    );
    if (remains)
      return yield* new TangledCli.TangledCliError({
        operation: input.operation,
        cwd: input.cwd,
        reason: "failed",
        detail: "Tangled did not say which reaction is yours, so it was not removed.",
      });
  });

  return TangledTickets.of({
    enrich,
    enrichOrNothing: Effect.fn("TangledTickets.enrichOrNothing")(
      function* (operation, ticketUri, viewer) {
        const read = yield* enrich(operation, ticketUri, viewer?.did ?? null).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("could not read Tangled handles and reactions", { error }),
          ),
          Effect.orElseSucceed((): TangledEnriched => ({
            data: {},
            handles: new Map(),
            comments: [],
          })),
        );
        return viewer === null
          ? read
          : { ...read, handles: new Map([...read.handles, [viewer.did, viewer.handle]]) };
      },
    ),
    account: Effect.fn("TangledTickets.account")((identifier) => Cache.get(accounts, identifier)),
    handles: Effect.fn("TangledTickets.handles")(function* (dids) {
      const found = yield* Effect.forEach(
        new Set(dids),
        (did) => Cache.get(accounts, did).pipe(Effect.orElseSucceed(() => null)),
        { concurrency: TangledCli.READ_LIMIT },
      );
      return new Map(
        found.flatMap((account) =>
          account === null || account.handle === INVALID_HANDLE
            ? []
            : [[account.did, account.handle] as const],
        ),
      );
    }),
    setReaction,
    resolveRepository: Effect.fn("TangledTickets.resolveRepository")(function* (operation, input) {
      const named = input.repository?.trim();
      const url = named || (input.context?.remoteUrl ?? (yield* checkoutRemote(input.cwd)));
      const did = url ? repositoryDid(url) : null;
      const repository =
        did !== null
          ? yield* Cache.get(repositoryNames, did)
          : url
            ? (repositoryFromRemote(url) ?? (named ? tangledRepository(named) : null))
            : null;
      if (repository !== null) return repository;
      return yield* new TangledCli.TangledCliError({
        operation,
        cwd: input.cwd,
        reason: "failed",
        detail: named
          ? "A Tangled repository is named owner/name or by its tangled.org URL."
          : "No Tangled repository remote was found.",
      });
    }),
    readHead: Effect.fn("TangledTickets.readHead")(function* (ticket) {
      return yield* withFork(ticket, yield* Cache.refresh(patches, headKey(ticket)));
    }),
    knownPatch: Effect.fn("TangledTickets.knownPatch")((ticket) =>
      Cache.get(patches, headKey(ticket)),
    ),
    knownHead: Effect.fn("TangledTickets.knownHead")(function* (ticket) {
      return yield* withFork(ticket, yield* Cache.get(patches, headKey(ticket)));
    }),
  });
});

export const layer = Layer.effect(TangledTickets, make);
