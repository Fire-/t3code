import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  firstNonEmptyLine,
  isMissingExecutable,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import { definition, TANGLED_PUBLIC_HOST } from "../shared/definition.ts";
import { decodeAuthStatus, type TangledLogin } from "./tangledSchemas.ts";

export const TANGLED_COMMAND = "tangled";

export const TANGLED_INSTALL_HINT =
  "Install the Tangled CLI with `curl -fsSL https://cli.tangled.org/install.sh | sh` or `brew install tangled/tap/tangled`, then run `tangled auth login <handle>`.";

const DEFAULT_TIMEOUT_MS = 30_000;
/** A pull request view carries its whole patch. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/**
 * The server runs four such processes at once for every host together. Two reads and one write
 * leave a slot for another host.
 */
export const READ_LIMIT = 2;
const VIEWER_TTL_MS = 60_000;
const MAX_DETAIL_LENGTH = 500;

/** Keeps the CLI from prompting, paging, or decorating output a program reads. */
export const TANGLED_HEADLESS_ENV: Readonly<Record<string, string>> = {
  NO_COLOR: "1",
  TANGLED_INTERACTIVE: "never",
  TANGLED_HYPERLINKS: "never",
  TANGLED_PAGER: "cat",
  TANGLED_DIFF_PAGER: "cat",
  TANGLED_CONFIG_ITEMS: "ui.graphics=none",
  GIT_TERMINAL_PROMPT: "0",
};
const GLOBAL_ARGS = ["--color", "never", "--no-pager"];

const rateLimitKey = { provider: definition.kind, host: TANGLED_PUBLIC_HOST };

export class TangledCliError extends Schema.TaggedError<TangledCliError>()("TangledCliError", {
  operation: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  userFacingDetail: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "missing-tool",
    "unauthenticated",
    "forbidden",
    "rate-limited",
    "not-found",
    "unreachable",
    "invalid-response",
    /** It landed, but what follows it did not. */
    "partial-write",
    /** It may have landed. */
    "unconfirmed-write",
    "failed",
  ]),
  /** What the CLI suggests, which can be the only words that name the cause. */
  hint: Schema.optional(Schema.String),
  /** When a rate-limited command may run again, in epoch milliseconds. */
  retryAt: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Tangled failed in ${this.operation}: ${this.detail}`;
  }
}

const UNAUTHENTICATED_DETAIL =
  "Tangled CLI is not signed in. Run `tangled auth login <handle>` on the T3 Code server and retry.";
const WRITE_TIMEOUT_DETAIL =
  "Tangled took too long to answer, so this may already be done. Check on Tangled before trying again.";
const RATE_LIMITED_DETAIL = "Tangled is limiting requests. Retry in a moment.";

const UNSEEN_COMMIT = /appview hasn't seen/iu;
/** The CLI names an account to choose here, which signing in again would not settle. */
const ACCOUNT_CHOICE = /`tangled\.user` is set to|none of them is the default account/iu;

/** Writes that landed in part, or may have. Each quotes its cause, whose own words mean a retry. */
const LANDED_WRITES: ReadonlyArray<readonly [TangledCliError["reason"], RegExp]> = [
  [
    "partial-write",
    /but marking it as merged failed|unattested record is still on the knot|deleting it from the knot failed too/iu,
  ],
  ["unconfirmed-write", /may have written the record before it failed/iu],
];

// A bare status code can be a pull request's number, so each is matched with the words around it.
const FAILURES: ReadonlyArray<readonly [TangledCliError["reason"], RegExp]> = [
  // The branch exists, whatever status the appview gave for its commit.
  ["failed", UNSEEN_COMMIT],
  ["unauthenticated", ACCOUNT_CHOICE],
  [
    "rate-limited",
    /429 too many requests|too many requests|returned 429|rate.?limit(?:ed| exceeded)/iu,
  ],
  [
    "unauthenticated",
    /not logged in|no account|needs an account|needs authentication|401 unauthorized|returned 401|session (?:\S+ )*(?:is |was |has )?(?:revoked|expired|invalid|no longer valid|been deleted)|OAuth session could not be restored|(?:Expired|Invalid)Token/iu,
  ],
  ["forbidden", /403 forbidden|returned 403|only (?:the |a )?(?:author|owner|collaborator)/iu],
  [
    "not-found",
    /\bnot found\b|\bno comment\b|has no (?:label|workflow)|does not exist|returned 404|is an issue, not|is a pull request, not|because it is an? (?:issue|pull request)/iu,
  ],
  [
    "unreachable",
    /error sending request|dns error|connection (?:refused|reset)|network is unreachable|deadline has elapsed|operation timed out/iu,
  ],
];

/**
 * The appview leaves fields out of an account it is still looking up, usually for a few seconds,
 * and the CLI then rejects the whole answer.
 */
const UNSETTLED_ACCOUNT = /resolveMiniDoc payload of \S+ from \S+ has an unexpected shape/u;
/** Every page of a long list can hold such an account, and each try gets past more of them. */
const UNSETTLED_RETRIES = 10;

/** The CLI's own exit code for a request that ran out of time. */
const TIMEOUT_EXIT_CODE = 8;

export function classifyTangledFailure(
  stderr: string,
  exitCode: number,
): Pick<TangledCliError, "reason" | "detail" | "hint"> {
  const lines = stderr.split(/\r?\n/u);
  const errorIndex = lines.findIndex((line) => /^Error: /u.test(line));
  // Warnings come first and can quote an account or a title.
  const report = errorIndex < 0 ? stderr : lines.slice(errorIndex).join("\n");
  const reason =
    [...LANDED_WRITES, ...FAILURES].find(([, pattern]) => pattern.test(report))?.[0] ??
    (exitCode === TIMEOUT_EXIT_CODE ? "unreachable" : "failed");
  if (reason === "unauthenticated" && !ACCOUNT_CHOICE.test(report))
    return { reason, detail: UNAUTHENTICATED_DETAIL };
  if (reason === "rate-limited") return { reason, detail: RATE_LIMITED_DETAIL };
  const message = Option.getOrElse(firstNonEmptyLine(report), () => "Tangled CLI command failed.");
  const hint = Array.from(report.matchAll(/^Hint: (.+)$/gmu), ([, text]) => text).join("\n");
  return {
    reason,
    detail: message.replace(/^Error: /u, "").slice(0, MAX_DETAIL_LENGTH),
    ...(hint === "" ? {} : { hint }),
  };
}

/** A failed write's hint says what is left to do, which can be all that is safe to do. */
function withHint(failure: ReturnType<typeof classifyTangledFailure>): typeof failure {
  if (failure.hint === undefined) return failure;
  const hints = failure.hint.split("\n").map((hint) => `Hint: ${hint}`);
  return { ...failure, detail: [failure.detail, ...hints].join(". ") };
}

/** Failures of the whole connection, which no single record should hide. */
export const isHostFailure = (error: TangledCliError): boolean =>
  error.reason === "missing-tool" ||
  error.reason === "unauthenticated" ||
  error.reason === "rate-limited" ||
  error.reason === "unreachable";

/** Tangled refuses an edit that changes nothing, where the text is already what was asked for. */
export const isUnchangedEdit = (error: TangledCliError): boolean =>
  error.reason === "failed" && /already has these values|^\S+ did not change/iu.test(error.detail);

/** The appview learns of a push a moment after it, and until then refuses to compare the branch. */
export const isUnseenCommit = (error: TangledCliError): boolean =>
  UNSEEN_COMMIT.test(error.hint ?? "");

export interface TangledRunInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  /** Arguments that may start with a dash, such as a label's name. */
  readonly operands?: ReadonlyArray<string>;
  /** `owner/name`. Always given when known, so the CLI never guesses from the checkout. */
  readonly repository?: string;
  readonly mode?: "read" | "write";
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly allowNonZeroExit?: boolean;
  readonly outputMode?: "error" | "truncate";
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
}

type Decode<A> = (raw: string) => Effect.Effect<A, Schema.SchemaError>;

export interface TangledViewer {
  readonly did: string;
  readonly handle: string;
}

/** The login the CLI acts as. */
export function currentLogin(logins: ReadonlyArray<TangledLogin>): TangledLogin | undefined {
  return logins.find((login) => login.current) ?? logins[0];
}

export class TangledCli extends Context.Service<
  TangledCli,
  {
    readonly run: (
      input: TangledRunInput,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, TangledCliError>;
    /** `run` with `--template json`, decoded. */
    readonly json: <A>(
      input: TangledRunInput,
      decode: Decode<A>,
    ) => Effect.Effect<A, TangledCliError>;
    /**
     * One appview method. It carries no sign-in, so it reads public repositories only. A POST
     * field is sent as JSON when it parses as JSON.
     */
    readonly api: <A>(
      input: {
        readonly operation: string;
        readonly cwd: string;
        readonly nsid: string;
        readonly method?: "get" | "post";
        readonly fields: Readonly<Record<string, string>>;
      },
      decode: Decode<A>,
    ) => Effect.Effect<A, TangledCliError>;
    /** The account the CLI acts as, held briefly because the CLI checks every login's session. */
    readonly viewer: (cwd: string) => Effect.Effect<TangledViewer, TangledCliError>;
  }
>()("@t3tools/source-control-tangled/server/TangledCli") {}

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const viewerLock = yield* Semaphore.make(1);
  let cachedViewer: { readonly viewer: TangledViewer; readonly expiresAt: number } | null = null;

  const spawn = Effect.fn("TangledCli.spawn")(function* (input: TangledRunInput) {
    const mode = input.mode ?? "read";
    const result = yield* host.process
      .run({
        operation: `Tangled.${input.operation}`,
        command: TANGLED_COMMAND,
        args: [
          ...GLOBAL_ARGS,
          ...(input.repository === undefined ? [] : ["--repo", input.repository]),
          ...input.args,
          ...(input.operands === undefined || input.operands.length === 0
            ? []
            : ["--", ...input.operands]),
        ],
        cwd: input.cwd,
        env: TANGLED_HEADLESS_ENV,
        // A failure's words are in stderr, which the host's own exit error leaves out.
        allowNonZeroExit: true,
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        outputMode: input.outputMode ?? "error",
        // Knots throttle an account's bursts of writes.
        concurrency: {
          key: `tangled:${mode}:${TANGLED_PUBLIC_HOST}`,
          limit: mode === "write" ? 1 : READ_LIMIT,
        },
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.onStdoutChunk === undefined ? {} : { onStdoutChunk: input.onStdoutChunk }),
      })
      .pipe(
        Effect.mapError((cause) => {
          const missing = isMissingExecutable(cause);
          const timedOut = cause._tag === "VcsProcessTimeoutError";
          return new TangledCliError({
            operation: input.operation,
            cwd: input.cwd,
            ...(missing
              ? { reason: "missing-tool", detail: TANGLED_INSTALL_HINT }
              : !timedOut
                ? { reason: "failed", detail: "Tangled CLI could not be run." }
                : mode === "write"
                  ? { reason: "unconfirmed-write", detail: WRITE_TIMEOUT_DETAIL }
                  : { reason: "unreachable", detail: "Tangled took too long to answer." }),
            cause,
          });
        }),
      );
    if (result.exitCode === 0 || input.allowNonZeroExit) return result;
    const failure = classifyTangledFailure(result.stderr, result.exitCode);
    return yield* new TangledCliError({
      operation: input.operation,
      cwd: input.cwd,
      ...(mode === "write" ? withHint(failure) : failure),
    });
  });

  const run: TangledCli["Service"]["run"] = Effect.fn("TangledCli.run")(function* (input) {
    const interactive = yield* SourceControlRateLimit.Interactive;
    const lease = yield* limits
      .check(rateLimitKey, { allowPaused: interactive || input.mode === "write" })
      .pipe(
        Effect.mapError(
          (cause) =>
            new TangledCliError({
              operation: input.operation,
              cwd: input.cwd,
              reason: "rate-limited",
              detail: cause.detail,
              retryAt: cause.retryAt,
              cause,
            }),
        ),
      );
    return yield* spawn(input).pipe(
      Effect.retry({
        times: UNSETTLED_RETRIES,
        schedule: Schedule.spaced("1 second"),
        while: (error) => input.mode !== "write" && UNSETTLED_ACCOUNT.test(error.detail),
      }),
      Effect.tap(() => limits.recordSuccess({ ...rateLimitKey, lease })),
      Effect.tapError((error) =>
        error.reason === "rate-limited"
          ? limits.recordRateLimit({ ...rateLimitKey, lease })
          : error.reason === "unauthenticated"
            ? Effect.sync(() => {
                cachedViewer = null;
              })
            : Effect.void,
      ),
    );
  });

  const decodeOutput = <A>(input: TangledRunInput, decode: Decode<A>) =>
    run(input).pipe(
      Effect.flatMap((result) =>
        decode(result.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new TangledCliError({
                operation: input.operation,
                cwd: input.cwd,
                reason: "invalid-response",
                detail: "Tangled CLI returned output this version of T3 Code cannot read.",
                cause,
              }),
          ),
        ),
      ),
    );

  const json: TangledCli["Service"]["json"] = (input, decode) =>
    decodeOutput({ ...input, args: [...input.args, "--template", "json"] }, decode);

  const api: TangledCli["Service"]["api"] = ({ nsid, method, fields, ...input }, decode) =>
    decodeOutput(
      {
        ...input,
        args: [
          "util",
          "api",
          nsid,
          ...(method === "post" ? ["--method", "post"] : []),
          ...Object.entries(fields).flatMap(([key, value]) => ["--field", `${key}=${value}`]),
        ],
      },
      decode,
    );

  const readViewer = Effect.fn("TangledCli.viewer")(function* (cwd: string) {
    const now = yield* Clock.currentTimeMillis;
    if (cachedViewer !== null && cachedViewer.expiresAt > now) return cachedViewer.viewer;
    const operation = "viewer";
    // The CLI prints every login and still exits non-zero when one of them has ended.
    const result = yield* run({
      operation,
      cwd,
      args: ["auth", "status", "--template", "json"],
      allowNonZeroExit: true,
    });
    const logins = yield* decodeAuthStatus(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new TangledCliError({
            operation,
            cwd,
            ...(result.exitCode === 0
              ? {
                  reason: "invalid-response" as const,
                  detail: "Tangled CLI returned an unreadable auth status.",
                }
              : classifyTangledFailure(result.stderr, result.exitCode)),
            cause,
          }),
      ),
    );
    const login = currentLogin(logins);
    if (login === undefined || /^(?:revoked|expired|invalid|deactivated)$/u.test(login.status))
      return yield* new TangledCliError({
        operation,
        cwd,
        reason: "unauthenticated",
        detail: UNAUTHENTICATED_DETAIL,
      });
    const viewer = { did: login.did, handle: login.handle };
    cachedViewer = { viewer, expiresAt: (yield* Clock.currentTimeMillis) + VIEWER_TTL_MS };
    return viewer;
  }, viewerLock.withPermits(1));

  return TangledCli.of({ run, json, api, viewer: readViewer });
});

export const layer = Layer.effect(TangledCli, make);
