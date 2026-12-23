import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { keepsBefore } from "./upgrade-ancestry.mjs";

// A throwaway repo with a diverged overlay: an `overlay/test` branch forked off
// main, then main (origin/main) moved on. `before` is the overlay's tip.
let repo = null;
let before = null;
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

const commit = (message, file = "f.txt") => {
  NodeFS.writeFileSync(NodePath.join(repo, file), `${message}\n`);
  git("add", file);
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", message);
};

const newRepo = () => {
  repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-ancestry-test-"));
  git("init", "--quiet", "-b", "main");
  commit("base");
  git("branch", "overlay/test");
  git("checkout", "--quiet", "overlay/test");
  commit("overlay work");
  before = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "main");
  commit("upstream change", "g.txt");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
};

afterEach(() => {
  if (repo) NodeFS.rmSync(repo, { recursive: true, force: true });
  repo = null;
  before = null;
});

describe("keepsBefore", () => {
  it("is true when the branch merged upstream normally", () => {
    newRepo();
    git("checkout", "--quiet", "overlay/test");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "--no-edit", "origin/main");
    expect(keepsBefore(repo, "overlay/test", before)).toBe(true);
  });

  it("is false when the branch was reset onto the base, dropping the old tip", () => {
    newRepo();
    git("checkout", "--quiet", "overlay/test");
    git("reset", "--hard", "origin/main");
    expect(keepsBefore(repo, "overlay/test", before)).toBe(false);
  });

  it("is true again after recovering with merge -s ours", () => {
    newRepo();
    git("checkout", "--quiet", "overlay/test");
    git("reset", "--hard", "origin/main");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "merge",
      "-s",
      "ours",
      "--no-edit",
      before,
    );
    expect(keepsBefore(repo, "overlay/test", before)).toBe(true);
  });

  it("is true without a recorded before, so older runs skip the check", () => {
    newRepo();
    expect(keepsBefore(repo, "overlay/test", null)).toBe(true);
    expect(keepsBefore(repo, "overlay/test", undefined)).toBe(true);
  });
});
