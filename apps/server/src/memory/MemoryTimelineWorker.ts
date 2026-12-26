import { type ProjectId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { type ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { timeoutResponse } from "@t3tools/provider-core/server/textGenerationOperations";
import { formatThreadTitleContext } from "@t3tools/provider-core/server/threadTitleContext";
import { byteLength, singleLine } from "@t3tools/shared/memoryText";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as MemorySnapshots from "./MemorySnapshots.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";
import { clipBytes, hideEmails, looksSecret } from "./memoryText.ts";

const SUMMARY_MAX_BYTES = 200;
const LEAF_MAX_RUNS = 20;
/** Fewer new runs than this wait a day, so one slow conversation does not fill the timeline. */
const LEAF_SOON_RUNS = 5;
const IDLE = Duration.minutes(10);
const IDLE_FEW_RUNS = Duration.hours(24);
const RETRY_AFTER = [Duration.minutes(1), Duration.minutes(10), Duration.hours(1)];
const RETRY_MERGE_DAILY = Duration.hours(24);
/** For an entry that cannot be saved, or a thread that cannot be read. */
const RETRY_SAVE_AFTER = Duration.hours(1);
/** Runners set their own limits; this one keeps a stuck call from ending the timeline for good. */
const SUMMARY_TIMEOUT = "5 minutes";

const LIVE: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
const ENDED: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "completed",
  "interrupted",
  "failed",
]);

// Causes and details can quote a conversation or a summary, so only an error's kind is logged.
class EmptySummaryError extends Schema.TaggedError<EmptySummaryError>()("EmptySummaryError", {}) {}
class MemoryModelOffError extends Schema.TaggedError<MemoryModelOffError>()(
  "MemoryModelOffError",
  {},
) {}

type ThreadEvent = Pick<OrchestrationV2DomainEvent, "type" | "threadId" | "payload">;

interface RunRow {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2RunStatus;
  readonly held: number | null;
  readonly endedAt: string;
}

const later = (left: string, right: string) => (left > right ? left : right);

const fromNow = (wait: Duration.Duration) =>
  DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(DateTime.addDuration(now, wait))));

const survives = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning(`The memory timeline could not ${what}.`).pipe(
            Effect.annotateLogs({ error: errorTag(cause) }),
          ),
    ),
  );

/**
 * Turns finished work into timeline entries once a thread has been quiet for a while, one model
 * call at a time. Everything it still owes is in the database, so events only tell it to look
 * again, and a restart picks up where it stopped.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* MemoryStore.MemoryStore;
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  const snapshots = yield* MemorySnapshots.MemorySnapshots;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  // A look at a thread reads, decides and writes. Interleaved with another one, or with a leaf
  // being saved, the older decision could overwrite the newer.
  const looking = yield* Semaphore.make(1);
  const wake = yield* Queue.sliding<void>(1);

  const followable = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    return (
      thread.deletedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      thread.linkOrigin == null &&
      thread.delegatedFrom == null &&
      (yield* store.mode(thread.projectId)) === "full" &&
      !(yield* snapshots.sharedWithGuest(thread.id))
    );
  });

  /** Reads what a thread still owes and saves when it is due. */
  const lookUnlocked = Effect.fnUntraced(function* (threadId: ThreadId) {
    const followed = yield* timeline.thread(threadId);
    if (followed === undefined) return undefined;
    const thread = yield* projections.findThread(threadId);
    if (thread === null || thread.deletedAt !== null) {
      yield* timeline.schedule({ threadId, dueAt: null, attempts: 0 });
      return undefined;
    }
    const runs = yield* sql<RunRow>`
      SELECT run_id AS "id", ordinal, status, json_extract(payload_json, '$.queueHeld') AS "held",
        COALESCE(completed_at, requested_at) AS "endedAt"
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND ordinal > ${followed.coveredThrough}
      ORDER BY ordinal
    `;
    if (!(yield* followable(thread))) {
      yield* timeline.skipThrough(threadId, runs.at(-1)?.ordinal ?? 0);
      return undefined;
    }
    if (thread.projectId !== followed.projectId) {
      yield* timeline.follow({ ...followed, projectId: thread.projectId });
    }
    const ended = runs.filter(({ status }) => ENDED.has(status));
    if (ended.length === 0) {
      // Only cancelled and rolled back runs, which leave nothing to say. A live run still owes its
      // entry, also when a message queued behind it was cancelled.
      const live = runs.findIndex(({ status }) => LIVE.has(status));
      const last = (live === -1 ? runs : runs.slice(0, live)).at(-1);
      yield* timeline.skipThrough(threadId, last?.ordinal ?? 0);
      return undefined;
    }
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const busy = runs.some(({ status, held }) => LIVE.has(status) && held !== 1);
    const after = (duration: Duration.Duration) =>
      DateTime.formatIso(
        DateTime.addDuration(
          DateTime.makeUnsafe(ended.map(({ endedAt }) => endedAt).reduce(later)),
          duration,
        ),
      );
    const due =
      ended.length >= LEAF_MAX_RUNS
        ? nowIso
        : busy
          ? null
          : thread.settledOverride === "settled"
            ? nowIso
            : after(followed.hasLeaf && ended.length < LEAF_SOON_RUNS ? IDLE_FEW_RUNS : IDLE);
    // After a failure the wait before the next try still counts.
    const dueAt =
      due !== null && followed.attempts > 0 && followed.dueAt !== null
        ? later(due, followed.dueAt)
        : due;
    if (dueAt !== followed.dueAt) {
      yield* timeline.schedule({ threadId, dueAt, attempts: followed.attempts });
      yield* Queue.offer(wake, undefined);
    }
    return dueAt !== null && dueAt <= nowIso
      ? { thread, followed, runs: ended.slice(0, LEAF_MAX_RUNS) }
      : undefined;
  });
  const look = Effect.fn("MemoryTimelineWorker.look")((threadId: ThreadId) =>
    looking.withPermits(1)(lookUnlocked(threadId)),
  );

  const observe = Effect.fnUntraced(function* (event: ThreadEvent) {
    switch (event.type) {
      case "run.created": {
        // Following starts with the first run made while memory is on: older ones stay out.
        const { ordinal } = event.payload as { readonly ordinal: number };
        if ((yield* timeline.thread(event.threadId)) === undefined) {
          const thread = yield* projections.findThread(event.threadId);
          if (thread === null || !(yield* followable(thread))) return;
          yield* timeline.follow({
            threadId: event.threadId,
            projectId: thread.projectId,
            coveredThrough: ordinal - 1,
          });
        }
        return yield* look(event.threadId);
      }
      case "run.updated":
      case "thread.settled":
      case "thread.unsettled":
      case "thread.guest-share-updated":
        return yield* look(event.threadId);
      default:
        return;
    }
  });

  /** Untraced, like its callers' own steps: an error here can quote the chat or the summary. */
  const summarize = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
    readonly kind: "thread" | "merge";
    readonly content: string;
  }) {
    const project = yield* projects.get(input.projectId);
    const modelSelection = yield* serverSettings.getMemoryModel(input.projectId);
    if (modelSelection === undefined) return yield* new MemoryModelOffError();
    // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
    const worktree =
      input.worktreePath !== null &&
      (yield* fileSystem.exists(input.worktreePath).pipe(Effect.orElseSucceed(() => false)))
        ? input.worktreePath
        : undefined;
    const ask = (rejectedBytes?: number) =>
      textGeneration
        .generateMemorySummary({
          cwd: worktree ?? Option.getOrThrow(project).workspaceRoot,
          kind: input.kind,
          content: input.content,
          rejectedBytes,
          modelSelection,
          projectId: input.projectId,
        })
        .pipe(
          timeoutResponse({ operation: "generateMemorySummary", responseTimeout: SUMMARY_TIMEOUT }),
          Effect.map(({ summary }) => singleLine(summary)),
          Effect.withTracerEnabled(false),
        );
    let text = yield* ask();
    if (byteLength(text) > SUMMARY_MAX_BYTES) {
      const long = text;
      text = yield* ask(byteLength(long)).pipe(Effect.orElseSucceed(() => long));
    }
    if (text === "") return yield* new EmptySummaryError();
    return { text: clipUnlessSecret(text), writtenBy: modelSelection.model };
  });

  const titleOf = (thread: OrchestrationV2AppThread) => ({
    text: clipUnlessSecret(singleLine(thread.title)) ?? "Summary withheld",
    writtenBy: "title",
  });

  const saveLeaf = Effect.fnUntraced(function* ({
    thread,
    followed,
    runs,
  }: NonNullable<Effect.Success<ReturnType<typeof look>>>) {
    const threadId = thread.id;
    const first = runs[0]!;
    const last = runs.at(-1)!;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user", "assistant"],
      messageRunIds: runs.map(({ id }) => id),
    });
    const content = formatThreadTitleContext(
      messages.filter(({ streaming }) => !streaming),
    ).message;
    if (content === "") {
      yield* timeline.skipThrough(threadId, last.ordinal);
      yield* look(threadId);
      return;
    }
    const written =
      followed.attempts > RETRY_AFTER.length
        ? titleOf(thread)
        : yield* summarize({
            projectId: thread.projectId,
            worktreePath: thread.worktreePath,
            kind: "thread",
            content,
          }).pipe(
            Effect.map(({ text, writtenBy }) =>
              text === null ? titleOf(thread) : { text, writtenBy },
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause) && followed.attempts >= RETRY_AFTER.length,
              (cause) =>
                logFailure("thread", followed.attempts, cause).pipe(Effect.as(titleOf(thread))),
            ),
          );
    const zone = DateTime.zoneMakeLocal();
    const localDate = (iso: string) =>
      DateTime.formatIsoDate(DateTime.setZone(DateTime.makeUnsafe(iso), zone));
    const dates = runs.map(({ endedAt }) => endedAt);
    yield* looking.withPermits(1)(
      Effect.gen(function* () {
        // The call can take minutes, and memory may be off or a guest invited by now.
        const current = yield* projections.findThread(threadId);
        if (current !== null && (yield* followable(current))) {
          yield* timeline.addLeaf({
            threadId,
            projectId: thread.projectId,
            coveredThrough: followed.coveredThrough,
            firstRun: first.ordinal,
            lastRun: last.ordinal,
            ...written,
            firstDate: localDate(dates.reduce((a, b) => (a < b ? a : b))),
            lastDate: localDate(dates.reduce(later)),
            endedAt: dates.reduce(later),
          });
        }
        yield* lookUnlocked(threadId);
      }),
    );
  });

  const writeLeaf = Effect.fn("MemoryTimelineWorker.writeLeaf")(function* ({
    threadId,
    attempts,
  }: MemoryTimeline.TimelineThread) {
    const retry = (wait: Duration.Duration, tried: number) =>
      fromNow(wait).pipe(
        Effect.flatMap((dueAt) => timeline.schedule({ threadId, dueAt, attempts: tried })),
      );
    // Looks again first: the thread may have become busy since this was scheduled.
    const work = yield* look(threadId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : logFailure("thread", attempts, cause).pipe(
              Effect.andThen(retry(RETRY_SAVE_AFTER, attempts)),
              Effect.as(undefined),
            ),
      ),
    );
    if (work === undefined) return;
    const tried = work.followed.attempts;
    // Neither a summary nor the title could be saved, so these runs stay out of the timeline.
    if (tried > RETRY_AFTER.length + 1) {
      yield* timeline.skipThrough(threadId, work.runs.at(-1)!.ordinal);
      yield* look(threadId);
      return;
    }
    const wait = RETRY_AFTER[tried] ?? RETRY_SAVE_AFTER;
    // Counted before the model is asked: were nothing saved after a failure either, the same call
    // would be made again and again.
    yield* retry(wait, tried + 1);
    yield* saveLeaf(work).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : logFailure("thread", tried, cause).pipe(Effect.andThen(retry(wait, tried + 1))),
      ),
    );
  });

  const writeMerge = Effect.fn("MemoryTimelineWorker.writeMerge")(function* (
    merge: MemoryTimeline.PendingMerge,
  ) {
    const [older, newer] = merge.halves;
    // Counted before the model is asked, as for a leaf.
    yield* timeline.retryMerge(
      merge.nodeId,
      yield* fromNow(RETRY_AFTER[merge.attempts] ?? RETRY_MERGE_DAILY),
    );
    const written =
      older === null || newer === null
        ? Effect.succeed({ text: older ?? newer, writtenBy: "copy" })
        : summarize({
            projectId: merge.projectId,
            worktreePath: null,
            kind: "merge",
            content: `${older}\n${newer}`,
          }).pipe(
            Effect.filterOrFail(
              ({ text }) => text !== null,
              () => new EmptySummaryError(),
            ),
          );
    yield* written.pipe(
      Effect.flatMap((summary) => timeline.finishMerge(merge, summary)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : logFailure("merge", merge.attempts, cause),
      ),
    );
  });

  /** Does everything due now, one job at a time. Returns when the next one is due. */
  const work = Effect.fnUntraced(function* () {
    while (true) {
      // What a project owes waits while its model is off. A settings change looks again.
      const projectIds = yield* Effect.filter(
        (yield* store.timelineProjects()).map(({ projectId }) => projectId),
        (projectId) =>
          serverSettings.getMemoryModel(projectId).pipe(Effect.map((model) => model !== undefined)),
      );
      const now = DateTime.formatIso(yield* DateTime.now);
      const thread = yield* timeline.nextThread(projectIds);
      if (thread?.dueAt != null && thread.dueAt <= now) {
        yield* writeLeaf(thread);
        continue;
      }
      const merge = yield* timeline.nextMerge(projectIds);
      if (merge !== undefined && (merge.retryAt === null || merge.retryAt <= now)) {
        yield* writeMerge(merge);
        continue;
      }
      const upcoming = [thread?.dueAt, merge?.retryAt].filter((at) => at != null);
      return upcoming.length === 0 ? null : upcoming.reduce((a, b) => (a < b ? a : b));
    }
  });

  /** Work done around a time without memory is never summarized, so both switches skip it. */
  const applySettings = Effect.fnUntraced(function* (
    before: ServerSettingsValue,
    after: ServerSettingsValue,
  ) {
    const full = (settings: ServerSettingsValue, projectId: ProjectId) =>
      resolveProjectSettings(settings, projectId).settings.agentMemory === "full";
    const changed = (yield* projects.list())
      .map(({ projectId }) => projectId)
      .filter((projectId) => full(before, projectId) !== full(after, projectId));
    yield* looking.withPermits(1)(Effect.forEach(changed, timeline.skipProject, { discard: true }));
    yield* Queue.offer(wake, undefined);
  });

  /** Looks at every followed thread: an event may have been missed while the server was down. */
  const recover = Effect.fn("MemoryTimelineWorker.recover")(function* () {
    yield* Effect.forEach(
      yield* timeline.followedThreads(),
      (threadId) => survives("read a thread", look(threadId)),
      { discard: true },
    );
  });

  const start = Effect.fn("MemoryTimelineWorker.start")(function* <E>(
    events: Stream.Stream<ThreadEvent, E>,
  ) {
    if (!store.available) return;
    yield* ServerActivation.forkParked(
      survives(
        "follow threads any longer",
        Stream.runForEach(events, (event) => survives("read a thread", observe(event))),
      ),
    );
    const settingsChanges = yield* serverSettings.subscribeChanges;
    let settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    yield* ServerActivation.forkParked(
      Stream.runForEach(settingsChanges, (next) => {
        const before = settings;
        settings = next;
        return before === undefined
          ? Effect.void
          : survives("apply a settings change", applySettings(before, next));
      }),
    );
    const deletions = yield* timeline.subscribeDeletions;
    yield* ServerActivation.forkParked(
      PubSub.take(deletions).pipe(Effect.andThen(Queue.offer(wake, undefined)), Effect.forever),
    );
    yield* ServerActivation.forkParked(
      survives("catch up", recover()).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            let next: string | null = null;
            yield* survives(
              "write an entry",
              Effect.gen(function* () {
                // After a database error, wait before trying again.
                next = DateTime.formatIso(
                  DateTime.addDuration(yield* DateTime.now, RETRY_AFTER[0]!),
                );
                next = yield* work();
              }),
            );
            const woken = Queue.take(wake);
            if (next === null) return yield* woken;
            const wait = DateTime.distance(yield* DateTime.now, DateTime.makeUnsafe(next));
            yield* woken.pipe(Effect.timeoutOption(wait));
          }).pipe(Effect.forever),
        ),
      ),
    );
  });

  return { start, observe, recover, work, applySettings };
});

/**
 * Null for text that looks secret. Keys and e-mail addresses are looked for in the whole text: a cut
 * could leave part of one unrecognized.
 */
const clipUnlessSecret = (text: string) =>
  looksSecret(text) ? null : clipBytes(hideEmails(text), SUMMARY_MAX_BYTES);

const errorTag = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : "defect";
};

const logFailure = (kind: "thread" | "merge", attempts: number, cause: Cause.Cause<unknown>) =>
  Effect.logWarning("Could not write a memory summary.").pipe(
    Effect.annotateLogs({ kind, attempts: attempts + 1, error: errorTag(cause) }),
  );
