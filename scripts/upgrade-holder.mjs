// The part of the upgrade that tells a worktree that only lags its branch from one that holds
// someone's work. A commit made on the branch from another worktree leaves this one with the
// old files, which git shows as staged changes that undo the commit.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const git = (cwd, ...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

const IN_PROGRESS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "rebase-merge",
  "rebase-apply",
];

// The older commit of its branch a worktree still holds, and that commit's tree; or null when
// its files may be someone's work.
export const staleCheckout = (cwd) => {
  const gitDir = git(cwd, "rev-parse", "--absolute-git-dir").out;
  if (!gitDir || IN_PROGRESS.some((f) => NodeFS.existsSync(NodePath.join(gitDir, f)))) return null;
  git(cwd, "update-index", "-q", "--refresh");
  if (git(cwd, "diff-files", "--quiet").code !== 0) return null;
  // A staged revert also matches an older commit. It is told apart by who made the tip: each
  // worktree's HEAD reflog lists only the commits that worktree made or switched to.
  const tip = git(cwd, "rev-parse", "HEAD").out;
  const lastSeen = git(cwd, "log", "-g", "-1", "--format=%H", "HEAD").out;
  if (!lastSeen || lastSeen === tip) return null;
  const tree = git(cwd, "write-tree").out;
  const older = git(cwd, "log", "--format=%H %T", "HEAD")
    .out.split("\n")
    .slice(1)
    .find((line) => line.endsWith(` ${tree}`));
  return tree && older ? { commit: older.split(" ")[0], tree } : null;
};

// Returns git's error, or "" once the worktree holds its branch's files. Git refuses when that
// would overwrite an untracked file.
export const refreshCheckout = (cwd, { commit }) => {
  const r = git(cwd, "read-tree", "-m", "-u", commit, "HEAD");
  return r.code === 0 ? "" : r.err || `git read-tree exited ${r.code}`;
};
