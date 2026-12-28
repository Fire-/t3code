import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { readState, saveState, withLock } from "./upgrade-state.mjs";

const MODULE = NodePath.join(import.meta.dirname, "upgrade-state.mjs");
let dir = null;
let file = null;

const render = (s) => `${s.status} ${s.notes.map((n) => n.text).join(",")}`;
const save = (state) => saveState(dir, file, state, render);
const load = () => readState(file);
const note = (state, text) => state.notes.push({ at: "t", text });

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-state-test-"));
  file = NodePath.join(dir, "2026-12-23", "state.json");
  save({
    id: "2026-12-23",
    status: "running",
    blocked: null,
    overlays: {
      "overlay/a": { status: "synced" },
      "overlay/b": { status: "synced", heldBy: "/w" },
    },
    requests: [
      { id: 1, status: "open" },
      { id: 2, status: "open" },
    ],
    steps: { sync: { status: "ok", note: "old" } },
    notes: [],
  });
});

afterEach(() => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

// A module script in its own process, given the state module and the paths the tests use.
const child = (body) =>
  NodeChildProcess.spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readState, saveState, withLock } from ${JSON.stringify(MODULE)};
       const [dir, file, name] = process.argv.slice(1);
       ${body}`,
      dir,
      file,
      "child",
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );

describe("saveState", () => {
  it("keeps what two loaded copies each added, removed, and changed", () => {
    const slow = load();
    const quick = load();
    note(quick, "quick");
    delete quick.overlays["overlay/b"].heldBy;
    quick.overlays["overlay/a"].fixes = ["one"];
    quick.requests[0].status = "done";
    save(quick);
    note(slow, "slow");
    slow.steps.check = { status: "ok" };
    slow.overlays["overlay/a"].fixes = ["two"];
    slow.requests[1].status = "declined";
    save(slow);
    const state = load();
    expect(state.notes.map((n) => n.text)).toEqual(["quick", "slow"]);
    expect(state.overlays["overlay/b"]).toEqual({ status: "synced" });
    expect(state.overlays["overlay/a"].fixes).toEqual(["one", "two"]);
    expect(state.steps.check).toEqual({ status: "ok" });
    expect(state.requests.map((r) => r.status)).toEqual(["done", "declined"]);
  });

  it("leaves a block on disk alone when this command never touched the status", () => {
    const slow = load();
    const blocker = load();
    Object.assign(blocker, { status: "blocked", blocked: "why" });
    save(blocker);
    note(slow, "slow");
    save(slow);
    expect(load()).toMatchObject({ status: "blocked", blocked: "why" });
  });

  it("does not bring back an overlay another command retired", () => {
    const slow = load();
    const retire = load();
    delete retire.overlays["overlay/b"];
    save(retire);
    slow.overlays["overlay/b"].check = { status: "ok" };
    save(slow);
    expect(Object.keys(load().overlays)).toEqual(["overlay/a"]);
  });

  it("drops a detail that a rerun of the step no longer has", () => {
    const state = load();
    state.steps.sync = { status: "ok", note: undefined };
    save(state);
    expect(load().steps.sync).toEqual({ status: "ok" });
  });

  it("saves twice from one command without repeating a note, and picks up what others saved", () => {
    const state = load();
    const overlay = state.overlays["overlay/a"];
    note(state, "first");
    save(state);
    const other = load();
    note(other, "other");
    save(other);
    overlay.after = "abc";
    note(state, "second");
    save(state);
    expect(load().notes.map((n) => n.text)).toEqual(["first", "other", "second"]);
    expect(load().overlays["overlay/a"].after).toBe("abc");
    expect(state.notes).toEqual(load().notes);
  });

  it("renders the report from the merged state", () => {
    const slow = load();
    const quick = load();
    note(quick, "quick");
    save(quick);
    note(slow, "slow");
    save(slow);
    expect(NodeFS.readFileSync(NodePath.join(NodePath.dirname(file), "report.md"), "utf8")).toBe(
      "running quick,slow",
    );
  });

  it("loses nothing when several processes save at once", async () => {
    const saves = Array.from({ length: 6 }, () =>
      child(`for (let i = 0; i < 20; i++) {
        const state = readState(file);
        state.notes.push({ at: "t", text: process.pid + ":" + i });
        saveState(dir, file, state, () => "");
      }`),
    );
    const codes = await Promise.all(saves.map((p) => NodeEvents.once(p, "exit")));
    expect(codes.map(([code]) => code)).toEqual(saves.map(() => 0));
    expect(new Set(load().notes.map((n) => n.text)).size).toBe(120);
  });
});

describe("withLock", () => {
  it("is free again after its holder is killed", async () => {
    const holder = child(`withLock(dir, () => {
      process.stdout.write("held");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });`);
    await NodeEvents.once(holder.stdout, "data");
    const exited = NodeEvents.once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;
    expect(withLock(dir, () => "mine")).toBe("mine");
  });
});
