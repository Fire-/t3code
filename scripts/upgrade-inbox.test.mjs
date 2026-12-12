import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { afterMet, splitAfter, waitsOn } from "./upgrade-inbox.mjs";

// A throwaway repo stands in for the main checkout: commit with and without the
// text, then point its local origin/main ref at the commit under test.
let repo = null;
const env = { ...process.env };
// The harness may inject git config (a hooksPath); a test repo wants none of it.
for (const k of [
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
]) {
  delete env[k];
}
env.GIT_CONFIG_GLOBAL = "/dev/null";
env.GIT_CONFIG_SYSTEM = "/dev/null";

const git = (...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (message) => {
  NodeFS.writeFileSync(NodePath.join(repo, "f.txt"), `${message}\n`);
  git("add", "f.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", message);
};

const originMain = (sha) => git("update-ref", "refs/remotes/origin/main", sha);

const newRepo = () => {
  repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-inbox-test-"));
  git("init", "--quiet");
  commit("first");
};

afterEach(() => {
  if (repo) NodeFS.rmSync(repo, { recursive: true, force: true });
  repo = null;
});

describe("afterMet", () => {
  it("is false before the commit lands on origin/main", () => {
    newRepo();
    expect(afterMet(repo, "(#50276)")).toBe(false);
  });

  it("is true once a commit message on origin/main contains the text", () => {
    newRepo();
    commit("handoff-test-hooks (#50276)");
    expect(afterMet(repo, "(#50276)")).toBe(false);
    originMain("HEAD");
    expect(afterMet(repo, "(#50276)")).toBe(true);
  });

  it("matches the text literally, not as a regex", () => {
    newRepo();
    commit("#50276 without the parens");
    originMain("HEAD");
    expect(afterMet(repo, "(#50276)")).toBe(false);
  });

  it("is false without an origin/main ref, instead of failing", () => {
    newRepo();
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(afterMet(repo, "anything")).toBe(false);
  });
});

describe("splitAfter", () => {
  it("passes arguments through unchanged without --after", () => {
    expect(splitAfter(["hello", "world"])).toEqual({ args: ["hello", "world"], after: null });
  });

  it("takes exactly one argument after --after, leaving the text in place", () => {
    expect(splitAfter(["--after", "(#50276)", "retire", "overlay/handoff-test-hooks"])).toEqual({
      args: ["retire", "overlay/handoff-test-hooks"],
      after: "(#50276)",
    });
    expect(splitAfter(["retire", "overlay/handoff-test-hooks", "--after", "(#50276)"])).toEqual({
      args: ["retire", "overlay/handoff-test-hooks"],
      after: "(#50276)",
    });
  });

  it("works with --note-file after the condition", () => {
    expect(splitAfter(["--after", "(#50276)", "--note-file", "/run/note.txt"])).toEqual({
      args: ["--note-file", "/run/note.txt"],
      after: "(#50276)",
    });
  });

  it("reports a missing or flag-like value as empty, so the caller can refuse it", () => {
    expect(splitAfter(["--after"])).toEqual({ args: [], after: "" });
    expect(splitAfter(["--after", "--note", "hi"])).toEqual({ args: ["--note", "hi"], after: "" });
  });
});

describe("waitsOn", () => {
  it("describes the condition the way the listing shows it", () => {
    expect(waitsOn("(#50276)")).toBe('waits for "(#50276)" on origin/main');
  });
});
