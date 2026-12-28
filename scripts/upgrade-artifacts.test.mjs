import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  BUILD_ARTIFACTS,
  onlyArtifactsDirty,
  restoreBuildArtifacts,
} from "./upgrade-artifacts.mjs";

// A throwaway repo that commits the generated artifact path plus another file,
// so the build's own output dirt can be told apart from someone's real work.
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

const ARTIFACT = "apps/desktop/src/preview/AnnotationStyles.generated.ts";

const git = (...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

// Porcelain columns start with a space, so this one cannot trim.
const gitRaw = (...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout;
};

const at = (file) => NodePath.join(repo, file);

const dirtyPaths = () =>
  gitRaw("status", "--porcelain")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).split(" -> ").pop());

const newRepo = () => {
  repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-artifacts-test-"));
  git("init", "--quiet", "-b", "main");
  NodeFS.mkdirSync(NodePath.dirname(at(ARTIFACT)), { recursive: true });
  NodeFS.writeFileSync(at(ARTIFACT), "generated css\n");
  NodeFS.writeFileSync(at("other.txt"), "other\n");
  git("add", ARTIFACT, "other.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "base");
};

afterEach(() => {
  if (repo) NodeFS.rmSync(repo, { recursive: true, force: true });
  repo = null;
});

describe("restoreBuildArtifacts", () => {
  it("restores nothing in a clean repo", () => {
    newRepo();
    expect(BUILD_ARTIFACTS).toEqual([ARTIFACT]);
    expect(restoreBuildArtifacts(repo)).toEqual([]);
    expect(onlyArtifactsDirty(repo)).toBe(false);
  });

  it("restores a modified artifact to HEAD", () => {
    newRepo();
    NodeFS.writeFileSync(at(ARTIFACT), "regenerated css\n");
    expect(onlyArtifactsDirty(repo)).toBe(true);
    expect(restoreBuildArtifacts(repo)).toEqual([ARTIFACT]);
    expect(NodeFS.readFileSync(at(ARTIFACT), "utf8")).toBe("generated css\n");
    expect(onlyArtifactsDirty(repo)).toBe(false);
  });

  it("restores an artifact staged and modified in the worktree", () => {
    newRepo();
    NodeFS.writeFileSync(at(ARTIFACT), "staged css\n");
    git("add", ARTIFACT);
    NodeFS.writeFileSync(at(ARTIFACT), "worktree css\n");
    expect(restoreBuildArtifacts(repo)).toEqual([ARTIFACT]);
    expect(NodeFS.readFileSync(at(ARTIFACT), "utf8")).toBe("generated css\n");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("restores only the artifact and leaves other files modified", () => {
    newRepo();
    NodeFS.writeFileSync(at(ARTIFACT), "regenerated css\n");
    NodeFS.writeFileSync(at("other.txt"), "edited\n");
    expect(onlyArtifactsDirty(repo)).toBe(false);
    expect(restoreBuildArtifacts(repo)).toEqual([ARTIFACT]);
    expect(NodeFS.readFileSync(at(ARTIFACT), "utf8")).toBe("generated css\n");
    expect(NodeFS.readFileSync(at("other.txt"), "utf8")).toBe("edited\n");
    expect(dirtyPaths()).toEqual(["other.txt"]);
  });

  it("does not count an untracked file as artifact dirt", () => {
    newRepo();
    NodeFS.writeFileSync(at("untracked.txt"), "new\n");
    expect(onlyArtifactsDirty(repo)).toBe(false);
    expect(restoreBuildArtifacts(repo)).toEqual([]);
    expect(dirtyPaths()).toEqual(["untracked.txt"]);
  });
});
