import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type { M } from "gt-react";

function formatWorkingTimer(startIso: string, endIso: string, m: M): string {
  const startedAtMs = Date.parse(startIso);
  const endedAtMs = Date.parse(endIso);
  return formatWholeSecondsDuration(endedAtMs - startedAtMs, m);
}

/** Elapsed time to `pausedIso`, or to now on the thread environment's server clock. */
export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
  pausedIso?: string,
): string {
  const endIso = pausedIso ?? new Date(toServerClock(environmentId, Date.now())).toISOString();
  return formatWorkingTimer(startIso, endIso, m);
}
