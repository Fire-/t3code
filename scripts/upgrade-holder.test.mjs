import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { refreshCheckout, staleCheckout } from "./upgrade-holder.mjs";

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
let holder = null;
let other = null;

const git = (cwd, ...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const write = (cwd, file, text) => NodeFS.writeFileSync(NodePath.join(cwd, file), text);
const read = (cwd, file) => NodeFS.readFileSync(NodePath.join(cwd, file), "utf8");
const status = () => git(holder, "status", "--porcelain");
const commit = (cwd, file, text) => {
  write(cwd, file, text);
  git(cwd, "add", file);
  git(cwd, "commit", "--quiet", "-m", text.trim());
};

// Moves the branch `holder` has checked out, from the `other` worktree.
const commitElsewhere = (file, text) => {
  git(other, "switch", "--quiet", "--ignore-other-worktrees", "overlay/a");
  commit(other, file, text);
  git(other, "switch", "--quiet", "--detach");
};

const refresh = () => {
  const stale = staleCheckout(holder);
  return stale ? refreshCheckout(holder, stale) : "not stale";
};

// `holder` has overlay/a checked out, with two commits of its own on it.
beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-holder-test-"));
  const main = NodePath.join(root, "main");
  holder = NodePath.join(root, "holder");
  other = NodePath.join(root, "other");
  NodeFS.mkdirSync(main);
  git(main, "init", "--quiet", "-b", "main");
  git(main, "config", "user.name", "t");
  git(main, "config", "user.email", "t@example.com");
  commit(main, "f.txt", "base\n");
  git(main, "worktree", "add", "--quiet", "-b", "overlay/a", holder);
  git(main, "worktree", "add", "--quiet", "--detach", other);
  commit(holder, "f.txt", "one\n");
  commit(holder, "f.txt", "two\n");
});

afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("a worktree whose branch moved elsewhere", () => {
  it("is refreshed, every time it happens", () => {
    for (const text of ["three\n", "four\n"]) {
      commitElsewhere("f.txt", text);
      expect(status()).toBe("M  f.txt");
      expect(refresh()).toBe("");
      expect(status()).toBe("");
      expect(read(holder, "f.txt")).toBe(text);
    }
  });

  it("is refreshed when git-overlay put the old tip second in a merge", () => {
    const old = git(holder, "rev-parse", "HEAD");
    git(other, "switch", "--quiet", "--detach", "main");
    commit(other, "upstream.txt", "upstream\n");
    git(other, "merge", "--quiet", "--no-edit", old);
    git(other, "update-ref", "refs/heads/overlay/a", "HEAD");
    expect(refresh()).toBe("");
    expect(status()).toBe("");
    expect(read(holder, "upstream.txt")).toBe("upstream\n");
  });

  it("names the tree it held, so the old files can be recovered", () => {
    const held = git(holder, "rev-parse", "HEAD^{tree}");
    commitElsewhere("f.txt", "three\n");
    expect(staleCheckout(holder).tree).toBe(held);
  });

  it("is refused with an unstaged edit on top", () => {
    commitElsewhere("g.txt", "three\n");
    write(holder, "f.txt", "mine\n");
    expect(refresh()).toBe("not stale");
    expect(read(holder, "f.txt")).toBe("mine\n");
  });

  it("is refused when the new commit adds a file that is untracked here", () => {
    write(holder, "new.txt", "mine\n");
    commitElsewhere("new.txt", "theirs\n");
    expect(refresh()).toContain("new.txt");
    expect(read(holder, "new.txt")).toBe("mine\n");
  });

  it.each(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"])(
    "is refused while %s says an operation is in progress",
    (marker) => {
      commitElsewhere("f.txt", "three\n");
      const file = NodePath.join(git(holder, "rev-parse", "--absolute-git-dir"), marker);
      if (marker.startsWith("rebase")) NodeFS.mkdirSync(file);
      else NodeFS.writeFileSync(file, `${git(holder, "rev-parse", "HEAD")}\n`);
      expect(refresh()).toBe("not stale");
      expect(read(holder, "f.txt")).toBe("two\n");
    },
  );
});

describe("a worktree with someone's staged work", () => {
  it("is refused when the staged files match no earlier commit", () => {
    commitElsewhere("g.txt", "three\n");
    write(holder, "f.txt", "mine\n");
    git(holder, "add", "f.txt");
    expect(refresh()).toBe("not stale");
    expect(git(holder, "show", ":f.txt")).toBe("mine");
  });

  it("is refused when they revert a commit made in that worktree", () => {
    git(holder, "checkout", "--quiet", "HEAD~1", "--", "f.txt");
    expect(refresh()).toBe("not stale");
    expect(read(holder, "f.txt")).toBe("one\n");
  });
});
