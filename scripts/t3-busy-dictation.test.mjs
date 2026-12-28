import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

const script = NodePath.join(import.meta.dirname, "t3-busy-dictation.sh");
let tmp = "";
let lease = "";

// The probe compares the lease with the machine's clock, so fixtures are written relative to it.
const secondsAgo = (seconds) => Date.now() - seconds * 1000; // oxlint-disable-line t3code/no-wall-clock-in-tests -- fixture timestamps, not timing

beforeEach(() => {
  tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-busy-dictation-test-"));
  lease = NodePath.join(tmp, "dictation-lease.json");
});
afterEach(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));

const probe = () => {
  const r = NodeChildProcess.spawnSync("bash", [script, lease], { encoding: "utf8" });
  return { status: r.status, busy: r.stdout.trim() };
};
const writeLease = (started, updated) =>
  NodeFS.writeFileSync(
    lease,
    JSON.stringify({
      recordingId: "rec-1",
      startedAt: secondsAgo(started),
      updatedAt: secondsAgo(updated),
    }),
  );

it("is idle without a lease", () => {
  expect(probe()).toEqual({ status: 0, busy: "" });
});

it.each([
  ["a recording that just sent a heartbeat", 120, 5, /^dictation recording for 12\ds$/],
  ["a client that stopped sending heartbeats", 120, 60, /^$/],
  ["a recording past the ten minute cap", 660, 5, /^$/],
  ["a clock that moved back after the heartbeat", -10, -10, /^dictation recording for 0s$/],
  ["timestamps far in the future, by the file's age", -9000, -9000, /^unreadable dictation lease/],
])("judges %s", (_, started, updated, expected) => {
  writeLease(started, updated);
  const result = probe();
  expect(result.status).toBe(0);
  expect(result.busy).toMatch(expected);
});

it("counts a malformed lease as busy only until its file passes the cap", () => {
  NodeFS.writeFileSync(lease, '{"recordingId":"rec');
  expect(probe()).toEqual({
    status: 0,
    busy: expect.stringMatching(/^unreadable dictation lease, \ds old$/),
  });
  const old = secondsAgo(660) / 1000;
  NodeFS.utimesSync(lease, old, old);
  expect(probe()).toEqual({ status: 0, busy: "" });
});

it("fails instead of reporting idle when the lease cannot be read", () => {
  NodeFS.mkdirSync(lease);
  expect(probe().status).toBe(2);
});
