import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  repositoryPathFromRemoteUrl,
  type SourceControlProviderContext,
} from "@t3tools/source-control-core/server/SourceControlProvider";
import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";

import { definition, tangledRepository } from "../shared/definition.ts";
import * as TangledCli from "./TangledCli.ts";
import {
  enrichedHandles,
  MINI_DOC_TYPE,
  patchFork,
  REACTIONS_SOURCE,
  REACTIONS_TYPE,
  repositoryName,
  type TangledHandles,
} from "./tangledMappers.ts";
import {
  decodeEnrichedResponse,
  decodePatchList,
  decodeRepoView,
  type TangledEnrichment,
  type TangledPatch,
  type TangledTicket,
} from "./tangledSchemas.ts";

const HEAD_CAPACITY = 2_000;
const FORK_CAPACITY = 200;
const OPEN_HEAD_TTL = Duration.minutes(5);
/** Nothing resubmits a pull request that has ended, and reopening it changes its key here. */
const ENDED_HEAD_TTL = Duration.days(1);
const FORK_TTL = Duration.minutes(10);
const COMMENT_PAGE_SIZE = 100;
/** Older comments keep their authors' DIDs and show no reactions. */
const COMMENT_PAGES = 5;

const headKey = (ticket: TangledTicket) =>
  [ticket.state, ticket.stateUpdatedAt ?? "", ticket.uri].join("\n");

/** Who the accounts around a ticket are, and what was reacted to it and its comments. */
export interface TangledEnriched {
  readonly data: TangledEnrichment;
  readonly handles: TangledHandles;
}
export interface TangledRepositoryInput {
  readonly cwd: string;
  readonly context?: SourceControlProviderContext;
  /** `owner/name` or a repository URL. */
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
    /** What the CLI's own reads leave out of a ticket. Only a signed-in `viewerDid` finds its reactions. */
    readonly enrich: (
      operation: string,
      ticketUri: string,
      viewerDid: string | null,
    ) => Effect.Effect<TangledEnriched, TangledCli.TangledCliError>;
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
          : key.startsWith("open\n")
            ? OPEN_HEAD_TTL
            : ENDED_HEAD_TTL,
      requireServicesAt: "lookup",
    },
  );
  const forks = yield* Cache.makeWith(
    (did: string) =>
      cli
        .json(
          { operation: "readFork", cwd, repository: did, args: ["repo", "view"] },
          decodeRepoView,
        )
        .pipe(Effect.map(repositoryName)),
    {
      capacity: FORK_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? FORK_TTL : Duration.zero),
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
        fork === null ? null : yield* Cache.get(forks, fork).pipe(Effect.orElseSucceed(() => null)),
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
            params: JSON.stringify(params),
            enrich: JSON.stringify(sources),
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
    };
  });

  return TangledTickets.of({
    enrich,
    resolveRepository: Effect.fn("TangledTickets.resolveRepository")(function* (operation, input) {
      const named = input.repository?.trim();
      const url = named ? null : (input.context?.remoteUrl ?? (yield* checkoutRemote(input.cwd)));
      const repository = named
        ? (repositoryFromRemote(named) ?? tangledRepository(named))
        : url
          ? repositoryFromRemote(url)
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
    knownHead: Effect.fn("TangledTickets.knownHead")(function* (ticket) {
      return yield* withFork(ticket, yield* Cache.get(patches, headKey(ticket)));
    }),
  });
});

export const layer = Layer.effect(TangledTickets, make);
