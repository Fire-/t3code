/**
 * Droid writes each session to `~/.factory/sessions/<cwd with "/" as "-">/<session id>.jsonl`: a
 * `session_start` record (id, title, cwd, `callingSessionId` on a subagent's session), then
 * `message` records wrapping what `load_session` returns. The folder name is lossy, so the cwd
 * comes from `session_start`.
 */
import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  droidTodoSteps,
  droidToolItemFields,
  droidToolItemType,
  type DroidToolItemFields,
} from "./events.ts";
import { visibleDroidMessage } from "./history.ts";
import { splitThoughtSections } from "./thoughtSections.ts";
import {
  droidMessageText,
  droidTaskCompletionOf,
  droidTaskResultReport,
  droidToolKind,
} from "./protocol.ts";
import { droidTaskCompletionOutcome, type DroidSubagentOutcome } from "./subagents.ts";

export const DROID_HOME_DIRECTORY = ".factory";
export const DROID_SESSIONS_DIRECTORY = "sessions";

// Droid's name for a session it has not titled yet.
const PLACEHOLDER_TITLE = "New Session";

export interface DroidTranscriptRecord {
  readonly type?: string | undefined;
  readonly id?: unknown;
  readonly title?: unknown;
  readonly timestamp?: string | undefined;
  readonly message?:
    | {
        readonly role?: string | undefined;
        readonly modelId?: unknown;
        readonly visibility?: unknown;
        readonly content?: unknown;
      }
    | undefined;
}

export interface DroidTranscriptFields {
  readonly sessionId: string | undefined;
  readonly title: string | undefined;
  readonly customTitle: string | null;
  readonly model: string | undefined;
  readonly contextTokens: number | null;
}

const trimmedString = (value: unknown): string | undefined =>
  Predicate.isString(value) && value.trim().length > 0 ? value.trim() : undefined;

const decodeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      id: Schema.optional(Schema.Unknown),
      title: Schema.optional(Schema.Unknown),
      timestamp: Schema.optional(Schema.String),
      message: Schema.optional(
        Schema.Struct({
          role: Schema.optional(Schema.String),
          modelId: Schema.optional(Schema.Unknown),
          visibility: Schema.optional(Schema.Unknown),
          content: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  ),
);

/** A transcript file's records. A line that is not one is skipped. */
export function droidTranscriptRecords(text: string): ReadonlyArray<DroidTranscriptRecord> {
  return text
    .split("\n")
    .flatMap((line) => (line.trim() === "" ? [] : Option.toArray(decodeTranscriptLine(line))));
}

// Droid names sessions by UUID; any other name could reach outside the sessions folder.
const SESSION_FILE_NAME = /^[\w-]+$/u;

const findDroidSessionFile = Effect.fn("findDroidSessionFile")(function* (
  home: string,
  sessionId: string,
  extension: string,
) {
  if (!SESSION_FILE_NAME.test(sessionId)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessions = path.join(home, DROID_HOME_DIRECTORY, DROID_SESSIONS_DIRECTORY);
  const fileName = `${sessionId}${extension}`;
  const folders = yield* fileSystem.readDirectory(sessions).pipe(Effect.orElseSucceed(() => []));
  for (const relative of [fileName, ...folders.map((folder) => path.join(folder, fileName))]) {
    const file = path.join(sessions, relative);
    if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) return file;
  }
  return undefined;
});

/**
 * Where a session's transcript is. Its folder is named for the cwd with symlinks resolved (`/tmp`
 * is `-private-tmp`), so every folder is looked in rather than one derived; some sessions sit at
 * the top.
 */
export const findDroidSessionTranscript = (home: string, sessionId: string) =>
  findDroidSessionFile(home, sessionId, ".jsonl");

export const findDroidSessionSettings = (home: string, sessionId: string) =>
  findDroidSessionFile(home, sessionId, ".settings.json");

/** Session id and title from `session_start`; the model of the latest assistant message. */
export function foldDroidTranscriptFields(
  fields: DroidTranscriptFields,
  record: DroidTranscriptRecord,
): DroidTranscriptFields {
  if (record.type === "session_start") {
    const title = trimmedString(record.title);
    return {
      ...fields,
      sessionId: fields.sessionId ?? trimmedString(record.id),
      title: title !== undefined && title !== PLACEHOLDER_TITLE ? title : fields.title,
    };
  }
  const model =
    record.type === "message" && record.message?.role === "assistant"
      ? trimmedString(record.message.modelId)
      : undefined;
  return model === undefined ? fields : { ...fields, model };
}

const visibleTranscriptMessage = (record: DroidTranscriptRecord) =>
  record.type !== "message" || record.message === undefined
    ? undefined
    : visibleDroidMessage({ ...record.message, id: record.id });

// Droid stores its own notices (errors, usage limits) as user messages only the user sees.
const isDroidNotice = (record: DroidTranscriptRecord) =>
  record.message?.role === "user" && record.message.visibility === "user_only";

/** The text the user saw of a conversation message, or `null` for anything else. */
export function droidTranscriptMessage(
  record: DroidTranscriptRecord,
): { readonly role: "user" | "assistant"; readonly text: string } | null {
  if (isDroidNotice(record)) return null;
  const visible = visibleTranscriptMessage(record);
  return visible === undefined ? null : { role: visible.role, text: visible.text };
}

function droidTranscriptNotice(record: DroidTranscriptRecord): string | undefined {
  return isDroidNotice(record) ? visibleTranscriptMessage(record)?.text : undefined;
}

export type DroidTranscriptActivity =
  | {
      readonly kind: "tool";
      readonly item: DroidToolItemFields;
      /** The list a TodoWrite call wrote; live turns also show it as a todo list. */
      readonly todoSteps?: ReadonlyArray<OrchestrationV2PlanStep>;
    }
  | {
      readonly kind: "subagent";
      readonly title: string | null;
      readonly prompt: string;
      readonly status: DroidSubagentOutcome["status"];
      readonly result: string | null;
    }
  | { readonly kind: "notice"; readonly message: string }
  | { readonly kind: "reasoning"; readonly text: string };

export type DroidTranscriptEntry =
  | {
      readonly type: "message";
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly timestamp: string | undefined;
    }
  | {
      readonly type: "activity";
      readonly startedAt: string | undefined;
      readonly completedAt: string | undefined;
      readonly activity: DroidTranscriptActivity;
      /** The call's `tool_use` id, on tools and subagents. */
      readonly toolUseId?: string;
      /** The Script call that made this call; live turns show only the Script. */
      readonly scriptToolUseId?: string;
    };

const blocksOf = (
  record: DroidTranscriptRecord,
): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  record.type === "message" && Array.isArray(record.message?.content)
    ? record.message.content.filter(Predicate.isObject)
    : [];

function storedTaskCompletion(record: DroidTranscriptRecord) {
  return record.type === "message" && record.message !== undefined
    ? droidTaskCompletionOf({ message: { ...record.message, id: record.id } })
    : undefined;
}

// Some models keep their thinking private and store only its signature.
function thinkingText(block: Readonly<Record<string, unknown>>): string | undefined {
  const text = block["thinking"];
  return block["type"] === "thinking" && Predicate.isString(text) && text.trim() !== ""
    ? text
    : undefined;
}

/** Whether the record holds history the importer shows: a visible message or notice, thinking, tool traffic, or a task report. */
export function isDroidTranscriptHistoryRecord(record: DroidTranscriptRecord): boolean {
  return (
    droidTranscriptMessage(record) !== null ||
    droidTranscriptNotice(record) !== undefined ||
    blocksOf(record).some(
      (block) =>
        block["type"] === "tool_use" ||
        block["type"] === "tool_result" ||
        thinkingText(block) !== undefined,
    ) ||
    storedTaskCompletion(record) !== undefined
  );
}

// A background Task's result only acknowledges the launch; its report arrives later as a message.
const BACKGROUND_TASK_ID = /^task_id: *(\S+)/mu;

interface PendingCall {
  readonly id: string;
  readonly scriptToolUseId: string | undefined;
}

interface PendingTool extends PendingCall {
  readonly kind: "tool";
  readonly name: string;
  readonly input: unknown;
  readonly startedAt: string | undefined;
  result?: {
    readonly content: unknown;
    readonly isError: boolean;
    readonly at: string | undefined;
  };
}

interface PendingTask extends PendingCall {
  readonly kind: "subagent";
  readonly title: string | null;
  readonly prompt: string;
  readonly startedAt: string | undefined;
  outcome?: DroidSubagentOutcome & { readonly at: string | undefined };
}

/**
 * A stored session as the user saw it live: the visible messages, the model's thinking, Droid's
 * notices, each tool call settled by its result, and each Task as a subagent with its report.
 * Plumbing is left out.
 */
export function droidTranscriptEntries(
  records: Iterable<DroidTranscriptRecord>,
): ReadonlyArray<DroidTranscriptEntry> {
  const order: Array<DroidTranscriptEntry | PendingTool | PendingTask> = [];
  const calls = new Map<string, PendingTool | PendingTask>();
  const backgroundTasks = new Map<string, PendingTask>();
  for (const record of records) {
    const at = record.timestamp;
    const completion = storedTaskCompletion(record);
    if (completion !== undefined) {
      const task = backgroundTasks.get(completion.taskId);
      if (task !== undefined && task.outcome === undefined) {
        task.outcome = { ...droidTaskCompletionOutcome(completion), at };
      }
      continue;
    }
    // Droid streams a reply's thinking before its text, so it goes ahead of the message.
    for (const block of blocksOf(record)) {
      const text = thinkingText(block);
      if (text === undefined) continue;
      // One bold-header section per activity, matching what the live stream shows; a section
      // that is only the blank preamble before the first header shows no empty row.
      for (const section of splitThoughtSections(text)) {
        if (section.trim() === "") continue;
        order.push({
          type: "activity",
          startedAt: at,
          completedAt: at,
          activity: { kind: "reasoning", text: section },
        });
      }
    }
    const message = droidTranscriptMessage(record);
    if (message !== null) order.push({ type: "message", ...message, timestamp: at });
    const notice = droidTranscriptNotice(record);
    if (notice !== undefined) {
      order.push({
        type: "activity",
        startedAt: at,
        completedAt: at,
        activity: { kind: "notice", message: notice },
      });
    }
    for (const block of blocksOf(record)) {
      if (block["type"] === "tool_use") {
        const id = trimmedString(block["id"]);
        const name = trimmedString(block["name"]);
        if (id === undefined || name === undefined || calls.has(id)) continue;
        const input = block["input"];
        const script = block["script_execution"];
        const scriptToolUseId = Predicate.isObject(script)
          ? trimmedString(script["outer_tool_use_id"])
          : undefined;
        const call: PendingTool | PendingTask =
          droidToolKind(name) === "task"
            ? {
                id,
                scriptToolUseId,
                kind: "subagent",
                title: Predicate.isObject(input)
                  ? (trimmedString(input["description"]) ?? null)
                  : null,
                prompt: Predicate.isObject(input) ? (trimmedString(input["prompt"]) ?? "") : "",
                startedAt: at,
              }
            : { id, scriptToolUseId, kind: "tool", name, input: input ?? {}, startedAt: at };
        calls.set(id, call);
        order.push(call);
        continue;
      }
      if (block["type"] !== "tool_result") continue;
      const call = calls.get(trimmedString(block["tool_use_id"]) ?? "");
      const isError = block["is_error"] === true;
      if (call?.kind === "tool" && call.result === undefined) {
        call.result = { content: block["content"], isError, at };
      } else if (call?.kind === "subagent" && call.outcome === undefined) {
        const taskId = BACKGROUND_TASK_ID.exec(droidMessageText(block["content"]))?.[1];
        if (taskId !== undefined && !isError) {
          backgroundTasks.set(taskId, call);
        } else {
          call.outcome = {
            status: isError ? "failed" : "completed",
            result: droidTaskResultReport(block["content"]) ?? null,
            at,
          };
        }
      }
    }
  }
  return order.map((entry): DroidTranscriptEntry => {
    if (!("kind" in entry)) return entry;
    const call = {
      toolUseId: entry.id,
      ...(entry.scriptToolUseId === undefined ? {} : { scriptToolUseId: entry.scriptToolUseId }),
    };
    if (entry.kind === "tool") {
      const settlement =
        entry.result === undefined
          ? ({ status: "interrupted" } as const)
          : {
              status: entry.result.isError ? ("failed" as const) : ("completed" as const),
              content: entry.result.content,
            };
      const itemType = droidToolItemType(entry.name, entry.input, true) ?? "dynamic_tool";
      const todoSteps = entry.name === "TodoWrite" ? droidTodoSteps(entry.input) : [];
      return {
        type: "activity",
        startedAt: entry.startedAt,
        completedAt: entry.result?.at ?? entry.startedAt,
        activity: {
          kind: "tool",
          item: droidToolItemFields(entry, itemType, settlement),
          ...(todoSteps.length === 0 ? {} : { todoSteps }),
        },
        ...call,
      };
    }
    return {
      type: "activity",
      startedAt: entry.startedAt,
      completedAt: entry.outcome?.at ?? entry.startedAt,
      activity: {
        kind: "subagent",
        title: entry.title,
        prompt: entry.prompt,
        status: entry.outcome?.status ?? "interrupted",
        result: entry.outcome?.result ?? null,
      },
      ...call,
    };
  });
}

/** The session a fork or rewind copied, which keeps the history it had then. */
export function droidSessionParentId(
  record: Readonly<Record<string, unknown>>,
): string | undefined {
  return record["type"] === "session_start" ? trimmedString(record["parent"]) : undefined;
}

/** A subagent's own session. Its parent's transcript already holds the task and its report. */
export function isDroidSubagentSessionStart(record: Readonly<Record<string, unknown>>): boolean {
  return (
    record["type"] === "session_start" && trimmedString(record["callingSessionId"]) !== undefined
  );
}
