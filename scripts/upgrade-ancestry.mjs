// The part of the upgrade that can run without a run or the real checkout:
// whether an overlay branch still contains its recorded pre-upgrade tip. The
// fork remote holds that tip and publish never force-pushes, so a branch that
// lost it can never be published.
import * as NodeChildProcess from "node:child_process";

const git = (cwd, ...args) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 20,
  });

// True when `before` is still an ancestor of the branch. Runs whose state has
// no recorded `before` (older runs) count as kept, so the caller skips them.
export const keepsBefore = (cwd, branch, before) => {
  if (!before) return true;
  return git(cwd, "merge-base", "--is-ancestor", before, branch).status === 0;
};
