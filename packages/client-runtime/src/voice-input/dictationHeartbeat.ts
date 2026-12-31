import type { EnvironmentDictationHeartbeat } from "@t3tools/contracts/speech";

import type { PreparedConnection } from "../connection/model.ts";

/** Three of these fit in the environment's 45 second lease. */
const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * Tells the environment that someone is dictating, so a restart there can wait. Call `beat` as
 * often as audio arrives: capture runs in a hidden tab, where timers are throttled.
 */
export function createDictationHeartbeat(input: {
  readonly createId: () => string;
  /** Best effort: a failed heartbeat must not affect the recording. */
  readonly send: (prepared: PreparedConnection, heartbeat: EnvironmentDictationHeartbeat) => void;
  readonly now?: () => number;
}) {
  const now = input.now ?? (() => performance.now());
  let live: { recordingId: string; prepared: PreparedConnection; sentAt: number } | null = null;
  return {
    beat: (prepared: PreparedConnection | null) => {
      if (prepared?.descriptor?.capabilities.dictationHeartbeat !== true) return;
      const at = now();
      if (live?.prepared === prepared && at - live.sentAt < HEARTBEAT_INTERVAL_MS) return;
      live = { recordingId: live?.recordingId ?? input.createId(), prepared, sentAt: at };
      input.send(prepared, { recordingId: live.recordingId, recording: true });
    },
    end: () => {
      if (live === null) return;
      const { prepared, recordingId } = live;
      live = null;
      input.send(prepared, { recordingId, recording: false });
    },
  };
}
