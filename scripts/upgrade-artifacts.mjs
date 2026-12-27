// The build regenerates some tracked files, so their local changes are build
// output, never someone's work: restoring them to HEAD loses nothing and keeps
// the tree clean for the upgrade's dirty checks.
import * as NodeChildProcess from "node:child_process";

export const BUILD_ARTIFACTS = ["apps/desktop/src/preview/AnnotationStyles.generated.ts"];

const git = (cwd, ...args) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 20,
  });

// Paths git status reports, untracked included; renames count as their new name.
const changedPaths = (cwd) =>
  git(cwd, "status", "--porcelain")
    .stdout.split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).split(" -> ").pop());

export const onlyArtifactsDirty = (cwd) => {
  const paths = changedPaths(cwd);
  return paths.length > 0 && paths.every((path) => BUILD_ARTIFACTS.includes(path));
};

// Restores every listed artifact that differs from HEAD in the worktree or the
// index; returns the paths it restored. Never touches any other path.
export const restoreBuildArtifacts = (cwd) => {
  const restored = [];
  for (const path of BUILD_ARTIFACTS) {
    if (!git(cwd, "status", "--porcelain", "--", path).stdout.trim()) continue;
    const r = git(cwd, "restore", "--source=HEAD", "--staged", "--worktree", "--", path);
    if (r.status !== 0) throw new Error(`git restore ${path} failed:\n${r.stderr || r.stdout}`);
    restored.push(path);
  }
  return restored;
};
