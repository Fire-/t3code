import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { type M, msg } from "gt-react";

function formatWorkingTimer(startIso: string, endIso: string, m: M): string | null {
  const startedAtMs = Date.parse(startIso);
  const endedAtMs = Date.parse(endIso);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) {
    return null;
  }

  const elapsedSeconds = Math.max(0, Math.floor((endedAtMs - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return m(msg`${{ seconds: elapsedSeconds }}s`);
  }

  return formatDuration(elapsedSeconds * 1_000, m);
}

/** Elapsed time to `pausedIso`, or to now on the thread environment's server clock. */
export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
  pausedIso?: string,
): string {
  const endIso = pausedIso ?? new Date(toServerClock(environmentId, Date.now())).toISOString();
  return formatWorkingTimer(startIso, endIso, m) ?? m(msg`${{ seconds: 0 }}s`);
}
