import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

/** Every Droid process appends to this one file; only its end is read. */
const DROID_LOG_TAIL_BYTES = 4 * 1024 * 1024;

export const droidLogPath = (path: Path.Path, home: string) =>
  path.join(home, ".factory", "logs", "droid-log-single.log");

export interface DroidRetryWait {
  readonly scheduledAtMs: number;
  readonly delayMs: number;
  readonly retryAtMs: number;
}

const RETRY_WAIT_LINE =
  /^\[([^\]]+)\] [A-Z]+: \[LLM\] Retry wait scheduled \| Context: (\{.*\})\s*$/;

function parseRetryWaitLine(
  line: string,
):
  | { readonly wait: DroidRetryWait; readonly sessionId: unknown; readonly statusCode: unknown }
  | undefined {
  const match = RETRY_WAIT_LINE.exec(line);
  if (match === null) return undefined;
  const scheduledAtMs = Date.parse(match[1]!);
  let context: unknown;
  try {
    context = JSON.parse(match[2]!);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(context) || !Number.isFinite(scheduledAtMs)) return undefined;
  const delayMs = context["delay"];
  if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs <= 0) return undefined;
  const tags = context["tags"];
  return {
    wait: { scheduledAtMs, delayMs, retryAtMs: scheduledAtMs + delayMs },
    sessionId: Predicate.isObject(tags) ? tags["sessionId"] : undefined,
    statusCode: context["statusCode"],
  };
}

export function latestDroidRateLimitWait(
  logText: string,
  sessionId: string,
): DroidRetryWait | undefined {
  const lines = logText.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (!line.includes("Retry wait scheduled") || !line.includes(sessionId)) continue;
    const parsed = parseRetryWaitLine(line);
    if (parsed === undefined) return undefined;
    if (parsed.sessionId !== sessionId) continue;
    return parsed.statusCode === 429 ? parsed.wait : undefined;
  }
  return undefined;
}

export function droidLongRateLimitWait(
  logText: string,
  sessionId: string,
  options: {
    readonly nowMs: number;
    readonly notBeforeMs: number;
    readonly minRemainingMs: number;
  },
): DroidRetryWait | undefined {
  const wait = latestDroidRateLimitWait(logText, sessionId);
  if (wait === undefined || wait.scheduledAtMs < options.notBeforeMs) return undefined;
  return wait.retryAtMs - options.nowMs > options.minRemainingMs ? wait : undefined;
}

export const readDroidLogTail = (
  fileSystem: FileSystem.FileSystem,
  logPath: string,
  maxBytes = DROID_LOG_TAIL_BYTES,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(logPath, { flag: "r" });
      const size = Number((yield* file.stat).size);
      // One byte early, so a newline just before the window keeps the first whole line.
      const start = Math.max(0, size - maxBytes - 1);
      yield* file.seek(BigInt(start), "start");
      const bytes = yield* file.readAlloc(size - start);
      const text = Option.match(bytes, {
        onNone: () => "",
        onSome: (value) => new TextDecoder().decode(value),
      });
      return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
    }),
  ).pipe(Effect.orElseSucceed((): string | undefined => undefined));
