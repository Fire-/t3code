import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const script = NodePath.join(import.meta.dirname, "t3-busy-bg.sh");

// A "server" process stands in for the T3 server, and children of it hold
// droid-bg-*.out files open the way Droid background commands (Execute with
// fireAndForget) do. Every fixture is its own process group, so afterEach can
// kill the whole tree without reaching anything outside the test.
const servers = [];
let tmp = null;

// Fixture milestones (a spawned writer taking its file) have no event to await;
// vitest has no TestClock, so the polls below wait on the real clock in small steps.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); // oxlint-disable-line t3code/no-real-time-wait-in-tests -- subprocess fixture, not a timing assertion

// The probe's input format names files droid-bg-<epoch-ms>-<uuid>.out, so fixture
// names need the real clock; no assertion measures elapsed runner time.
const epochMs = () => Date.now(); // oxlint-disable-line t3code/no-wall-clock-in-tests -- fixture naming, not timing

const newTmp = () => {
  tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-busy-bg-test-"));
  return tmp;
};

const startServer = (writerFiles) => {
  // One writer child per file: redirect stdout/stderr to it, then sleep.
  const body = 'for f in "${@:1}"; do bash -c \'exec >"$1" 2>&1; sleep 30\' _ "$f" & done; wait';
  const server = NodeChildProcess.spawn("bash", ["-c", body, "server", ...writerFiles], {
    stdio: "ignore",
    detached: true,
  });
  servers.push(server);
  return server;
};

// A live server with the three interesting file kinds: a fresh background
// command, one older than any max age, and a name whose age cannot be parsed.
const startStandard = () => {
  newTmp();
  const uuid = "11111111-2222-3333-4444-555555555555";
  const now = epochMs();
  const live = NodePath.join(tmp, `droid-bg-${now}-${uuid}.out`);
  const old = NodePath.join(tmp, `droid-bg-${now - 3 * 3600 * 1000}-${uuid}.out`);
  const bad = NodePath.join(tmp, `droid-bg-not-a-timestamp-${uuid}.out`);
  const server = startServer([live, old, bad]);
  return { server, live, old, bad };
};

const waitForWriter = async (file) => {
  // Bounded by attempts, not wall clock: 100 polls x 50 ms.
  for (let attempt = 0; attempt < 100; attempt++) {
    const r = NodeChildProcess.spawnSync("lsof", ["-t", file], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return;
    await sleep(50);
  }
  throw new Error(`no writer appeared for ${file}`);
};

const run = (serverPid, maxAge) => {
  const args = [script, String(serverPid), tmp];
  if (maxAge !== undefined) args.push(String(maxAge));
  return NodeChildProcess.spawnSync("bash", args, { encoding: "utf8" });
};

const lines = (r) =>
  r.stdout
    .trim()
    .split("\n")
    .filter((l) => l.length > 0);

const startFixtureServer = () => {
  newTmp();
  return startServer([]);
};

afterEach(() => {
  for (const server of servers) {
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {
      server.kill("SIGKILL");
    }
  }
  servers.length = 0;
  if (tmp) NodeFS.rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe("t3-busy-bg", () => {
  it("lists a live writer under the given server pid", async () => {
    const { server, live } = startStandard();
    await waitForWriter(live);
    const r = run(server.pid);
    expect(r.status).toBe(0);
    expect(lines(r).length).toBe(2); // live + unparseable; the old one is skipped
    const fresh = lines(r).find((l) => /^\d+ \d+ /.test(l));
    expect(fresh).toBeDefined();
    const [pid, age] = fresh.split(" ");
    expect(Number(age)).toBeGreaterThanOrEqual(0);
    expect(Number(age)).toBeLessThan(15);
    // The reported pid belongs to the fixture's process group (bash may have
    // exec-optimized the writer into sleep, so depth in the tree varies).
    const group = NodeChildProcess.spawnSync("pgrep", ["-g", String(server.pid)], {
      encoding: "utf8",
    }).stdout.trim();
    expect(group.split("\n")).toContain(pid);
  });

  it("does not list writers under an unrelated server pid", async () => {
    const { live } = startStandard();
    await waitForWriter(live);
    // A second process with no relation to the writers: nothing is its descendant.
    const unrelated = NodeChildProcess.spawn("bash", ["-c", "sleep 30"], {
      stdio: "ignore",
      detached: true,
    });
    servers.push(unrelated);
    const r = run(unrelated.pid);
    expect(r.status).toBe(0);
    expect(lines(r)).toEqual([]);
  });

  it("does not list a finished command whose file nobody holds open", () => {
    const server = startFixtureServer();
    NodeFS.writeFileSync(NodePath.join(tmp, `droid-bg-${epochMs()}-abcd.out`), "done\n");
    const r = run(server.pid);
    expect(r.status).toBe(0);
    expect(lines(r)).toEqual([]);
  });

  it("skips a writer whose filename is older than max age", async () => {
    newTmp();
    const minAgo = NodePath.join(
      tmp,
      `droid-bg-${epochMs() - 60_000}-11111111-2222-3333-4444-555555555555.out`,
    );
    const bad = NodePath.join(
      tmp,
      "droid-bg-not-a-timestamp-11111111-2222-3333-4444-555555555556.out",
    );
    const server = startServer([minAgo, bad]);
    await waitForWriter(minAgo);
    const r = run(server.pid, 30); // 60 s old, cutoff 30 s: skipped
    expect(r.status).toBe(0);
    // Only the unparseable name survives the age cutoff.
    expect(lines(r).length).toBe(1);
    expect(lines(r)[0]).toMatch(/^\d+ - -$/);
  });

  it("counts an unparseable filename as busy, without an age", async () => {
    const { server, bad } = startStandard();
    await waitForWriter(bad);
    const r = run(server.pid);
    expect(r.status).toBe(0);
    const badLine = lines(r).find((l) => /^\d+ - -/.test(l));
    expect(badLine).toBeDefined();
    expect(badLine).toMatch(/^\d+ - -$/);
  });
});
