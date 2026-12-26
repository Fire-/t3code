import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

// The sync task from .mise.toml, run as bash in a throwaway checkout whose origin is a bare
// repo. git-overlay is the real script unless a test links a stub in its place; the stub
// leaves the state a conflict or a bad exit would leave behind.
const MISE = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../.mise.toml"), "utf8");
const SYNC = (() => {
  const start = MISE.indexOf("[tasks.sync]");
  const open = MISE.indexOf("run = '''\n", start);
  if (start < 0 || open < 0) throw new Error("no [tasks.sync] run block in .mise.toml");
  const body = open + "run = '''\n".length;
  const close = MISE.indexOf("\n'''", body);
  if (close < 0) throw new Error("unterminated [tasks.sync] run block in .mise.toml");
  return MISE.slice(body, close + 1);
})();

// The runbook runs tests under a temp HOME, so read the real home from the passwd entry.
const REAL_GIT_OVERLAY = NodePath.join(NodeOS.userInfo().homedir, "code/git-overlay/git-overlay");
const STAGING = "overlay/aaa-overlayed-on-top-of-origin/main";
const STALE = "overlay/zzz-overlayed-on-top-of-origin/main";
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

let root = null;
let work = null;
let home = null;
let log = null;

const git = (cwd, ...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0)
    throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const exitCode = (cwd, ...args) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], { env }).status;
const identify = (cwd) => {
  git(cwd, "config", "user.name", "t");
  git(cwd, "config", "user.email", "t@example.com");
};
const commitFile = (cwd, file, text, message) => {
  NodeFS.writeFileSync(NodePath.join(cwd, file), `${text}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "--quiet", "-m", message);
};

// origin/main gains upstream.txt after the overlays branch off, so both overlays are pending.
// overlay/aaa changes shared.txt; overlay/bbb adds bbb.txt.
const newFixture = ({ staleStaging = false } = {}) => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-sync-test-"));
  const origin = NodePath.join(root, "origin.git");
  const seed = NodePath.join(root, "seed");
  const upstream = NodePath.join(root, "upstream");
  work = NodePath.join(root, "work");
  home = NodePath.join(root, "home");
  log = NodePath.join(root, "stub.log");
  NodeFS.mkdirSync(home);
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "init", "--quiet", "-b", "main", seed);
  identify(seed);
  commitFile(seed, "shared.txt", "base", "base");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, work);
  identify(work);
  for (const [branch, file, text] of [
    ["overlay/aaa", "shared.txt", "aaa"],
    ["overlay/bbb", "bbb.txt", "bbb"],
  ]) {
    git(work, "checkout", "--quiet", "-b", branch, "main");
    commitFile(work, file, text, branch);
    git(work, "checkout", "--quiet", "main");
  }
  if (staleStaging) {
    git(work, "checkout", "--quiet", "-b", STALE, "main");
    commitFile(work, "zzz.txt", "zzz", "leftover staging");
    git(work, "checkout", "--quiet", "main");
  }
  git(root, "clone", "--quiet", origin, upstream);
  identify(upstream);
  commitFile(upstream, "upstream.txt", "upstream", "upstream");
  git(upstream, "push", "--quiet", "origin", "main");
};

const linkGitOverlay = (target) => {
  NodeFS.mkdirSync(NodePath.join(home, "code/git-overlay"), { recursive: true });
  NodeFS.symlinkSync(target, NodePath.join(home, "code/git-overlay/git-overlay"));
};

// Test double for git-overlay: logs each call, then leaves the state STUB_MODE names.
// "conflict" stops with a merge conflict and exit 1, as git-overlay does; "leave" exits 0
// with the staging branch still there.
const STUB = `#!/bin/bash
echo "$*" >> "$STUB_LOG"
base=$1
layer=$2
staging="$layer-overlayed-on-top-of-$base"
git checkout -q -b "$staging" "$base" || exit 42
if [ "$STUB_MODE" = conflict ]; then
  echo "staging side" > shared.txt
  git -c user.name=t -c user.email=t@example.com commit -q -am "staging side" || exit 42
  git -c user.name=t -c user.email=t@example.com merge --no-edit "$layer" >/dev/null 2>&1
  echo "You appear to have merge conflicts. Resolve them, then run git overlay --continue."
  exit 1
fi
git -c user.name=t -c user.email=t@example.com merge --no-edit "$layer" >/dev/null 2>&1 || exit 42
exit 0
`;
const linkStub = () => {
  NodeFS.mkdirSync(NodePath.join(home, "code/git-overlay"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, "code/git-overlay/git-overlay"), STUB, { mode: 0o755 });
};

const runSync = (stubMode = "", extra = {}) => {
  const r = NodeChildProcess.spawnSync("bash", ["-c", SYNC], {
    cwd: work,
    encoding: "utf8",
    env: { ...env, HOME: home, STUB_LOG: log, STUB_MODE: stubMode, ...extra },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const stubCalls = () =>
  NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [];
const isAncestor = (a, b) => exitCode(work, "merge-base", "--is-ancestor", a, b) === 0;
const branchExists = (name) =>
  exitCode(work, "show-ref", "--verify", "--quiet", `refs/heads/${name}`) === 0;

// Pins today's upstream as upgrade/main, then moves origin/main past it, once with a fetch
// and once more without.
const pinUpstream = () => {
  const upstream = NodePath.join(root, "upstream");
  git(work, "fetch", "--quiet", "origin", "main");
  git(work, "update-ref", "refs/remotes/upgrade/main", "origin/main");
  commitFile(upstream, "later.txt", "later", "later");
  git(upstream, "push", "--quiet", "origin", "main");
  git(work, "fetch", "--quiet", "origin", "main");
  commitFile(upstream, "unfetched.txt", "unfetched", "unfetched");
  git(upstream, "push", "--quiet", "origin", "main");
};
afterEach(() => {
  if (root) NodeFS.rmSync(root, { recursive: true, force: true });
  root = null;
  work = null;
  home = null;
  log = null;
});

describe("sync task", () => {
  it("syncs every pending overlay with the real git-overlay", () => {
    newFixture();
    linkGitOverlay(REAL_GIT_OVERLAY);
    const r = runSync();
    expect(r.code, r.out).toBe(0);
    expect(isAncestor("origin/main", "overlay/aaa")).toBe(true);
    expect(isAncestor("origin/main", "overlay/bbb")).toBe(true);
  });

  it("ignores a leftover staging branch instead of overlaying it", () => {
    newFixture({ staleStaging: true });
    linkGitOverlay(REAL_GIT_OVERLAY);
    const r = runSync();
    expect(r.code, r.out).toBe(0);
    expect(isAncestor("origin/main", "overlay/aaa")).toBe(true);
    expect(isAncestor("origin/main", "overlay/bbb")).toBe(true);
    expect(branchExists(STALE)).toBe(true);
  });

  it("stops on the overlay when git-overlay fails without a conflict", () => {
    newFixture();
    // git-overlay's first checkout of origin/main fails (exit 41) while an untracked file
    // of that name is in the way.
    NodeFS.writeFileSync(NodePath.join(work, "upstream.txt"), "local\n");
    linkGitOverlay(REAL_GIT_OVERLAY);
    const r = runSync();
    expect(r.code).toBe(3);
    expect(r.out).toContain("ERROR: sync stopped: git-overlay exited 41 on overlay/aaa");
    expect(r.out).toContain("no staging branch was left behind");
    expect(isAncestor("origin/main", "overlay/bbb")).toBe(false);
  });

  it("stops on a conflict, names the staging branch, and reattaches the other checkouts", () => {
    newFixture();
    const linked = NodePath.join(root, "linked");
    git(work, "worktree", "add", "--quiet", linked, "overlay/aaa");
    linkStub();
    const r = runSync("conflict");
    expect(r.code).toBe(3);
    expect(r.out).toContain("ERROR: sync stopped: git-overlay exited 1 on overlay/aaa");
    expect(r.out).toContain(`staging branch: ${STAGING}`);
    expect(r.out).toContain("conflicted files: shared.txt");
    expect(r.out).toContain("then run: bash ~/code/git-overlay/git-overlay --continue");
    expect(r.out).toContain("resolved overlay/aaa --note");
    expect(r.out).toContain("and rerun: mise run sync");
    expect(stubCalls()).toEqual(["origin/main overlay/aaa"]);
    expect(git(linked, "rev-parse", "--abbrev-ref", "HEAD")).toBe("overlay/aaa");
  });

  it("stops when git-overlay exits 0 but leaves its staging branch behind", () => {
    newFixture();
    linkStub();
    const r = runSync("leave");
    expect(r.code).toBe(3);
    expect(r.out).toContain(
      "ERROR: sync stopped: git-overlay exited 0 but did not finish overlay/aaa",
    );
    expect(r.out).toContain(`staging branch: ${STAGING}`);
    expect(stubCalls()).toEqual(["origin/main overlay/aaa"]);
  });

  it("overlays onto the pinned upstream without fetching", () => {
    newFixture();
    linkGitOverlay(REAL_GIT_OVERLAY);
    pinUpstream();
    const tracked = git(work, "rev-parse", "origin/main");
    const r = runSync("", { T3_UPSTREAM_REF: "upgrade/main" });
    expect(r.code, r.out).toBe(0);
    for (const b of ["overlay/aaa", "overlay/bbb"]) {
      expect(isAncestor("upgrade/main", b)).toBe(true);
      expect(isAncestor("origin/main", b)).toBe(false);
    }
    expect(git(work, "rev-parse", "origin/main")).toBe(tracked);
  });

  it.each(["conflict", "leave"])("names the pinned staging branch on %s", (mode) => {
    newFixture();
    linkStub();
    pinUpstream();
    const r = runSync(mode, { T3_UPSTREAM_REF: "upgrade/main" });
    expect(r.code).toBe(3);
    expect(r.out).toContain("staging branch: overlay/aaa-overlayed-on-top-of-upgrade/main");
  });
});
