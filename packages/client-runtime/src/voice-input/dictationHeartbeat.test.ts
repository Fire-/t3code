import type { EnvironmentDictationHeartbeat } from "@t3tools/contracts/speech";
import { expect, it } from "vite-plus/test";

import type { PreparedConnection } from "../connection/model.ts";
import { createDictationHeartbeat } from "./dictationHeartbeat.ts";

const connection = (dictationHeartbeat?: boolean) =>
  ({ descriptor: { capabilities: { dictationHeartbeat } } }) as unknown as PreparedConnection;

function harness() {
  let clock = 0;
  let ids = 0;
  const sent: Array<readonly [PreparedConnection, EnvironmentDictationHeartbeat]> = [];
  const heartbeat = createDictationHeartbeat({
    createId: () => `recording-${++ids}`,
    send: (prepared, payload) => sent.push([prepared, payload]),
    now: () => clock,
  });
  return { heartbeat, sent, advance: (ms: number) => (clock += ms) };
}

it("holds one lease per recording across a reconnect and ends it once", () => {
  const { heartbeat, sent, advance } = harness();
  const before = connection(true);
  const after = connection(true);
  heartbeat.beat(before);
  advance(14_000);
  heartbeat.beat(before);
  expect(sent).toHaveLength(1);
  advance(1_000);
  heartbeat.beat(before);
  heartbeat.beat(null);
  // A restarted environment has forgotten the recording, so it hears about it at once.
  heartbeat.beat(after);
  heartbeat.end();
  heartbeat.end();
  const first = { recordingId: "recording-1", recording: true };
  expect(sent).toEqual([
    [before, first],
    [before, first],
    [after, first],
    [after, { recordingId: "recording-1", recording: false }],
  ]);
  heartbeat.beat(after);
  expect(sent.at(-1)?.[1]).toEqual({ recordingId: "recording-2", recording: true });
});

it("sends nothing to an environment without the endpoint", () => {
  const { heartbeat, sent } = harness();
  heartbeat.beat(connection());
  heartbeat.end();
  expect(sent).toEqual([]);
});
