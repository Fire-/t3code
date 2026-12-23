import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

// upgrade.mjs runs its CLI when imported, so these tests run it as a child process in a
// throwaway main checkout that holds a copy of the scripts, as the real checkout does.
const SCRIPTS = import.meta.dirname;
const RUN = "2026-12-10";
const STAGING = "overlay/aaa-overlayed-on-top-of-origin/main";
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
let repo = null;

const git = (...args) => {
  const r = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

// Main checkout on `local`, with origin/main as its only commit. Every overlay branch a
// test adds starts at origin/main, so each one already contains it.
const newRepo = () => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-overlays-test-"));
  repo = NodePath.join(root, "main");
  NodeFS.mkdirSync(repo);
  git("init", "--quiet", "-b", "local");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  NodeFS.writeFileSync(NodePath.join(repo, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "--quiet", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  NodeFS.mkdirSync(NodePath.join(repo, "scripts"));
  for (const file of NodeFS.readdirSync(SCRIPTS)) {
    if (/^upgrade(-[a-z]+)?\.mjs$/.test(file)) {
      NodeFS.copyFileSync(NodePath.join(SCRIPTS, file), NodePath.join(repo, "scripts", file));
    }
  }
};

const sha = (ref) => git("rev-parse", ref);

// The run state the CLI reads. Overlays are this run's entries, keyed by branch name.
const writeRun = ({ status = "running", steps = {}, overlays = {} }) => {
  const base = sha("origin/main");
  const state = {
    id: RUN,
    status,
    blocked: null,
    startedAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    upstream: { before: base, after: base, commits: 0 },
    local: { before: sha("local"), forkBefore: null },
    overlays,
    requests: [],
    steps,
    notes: [],
  };
  const dir = NodePath.join(root, "upgrades", RUN);
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "upgrades", "current"), `${RUN}\n`);
  NodeFS.writeFileSync(NodePath.join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
};

const readState = () =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(root, "upgrades", RUN, "state.json"), "utf8"));

// One call to the real CLI. `extra` can override PATH to put a stub `mise` first.
const upgrade = (args, extra = {}) => {
  const r = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(repo, "scripts", "upgrade.mjs"), ...args],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...env, T3_UPGRADE_DIR: NodePath.join(root, "upgrades"), ...extra },
    },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
};

afterEach(() => {
  if (root) NodeFS.rmSync(root, { recursive: true, force: true });
  root = null;
  repo = null;
});

// Two overlays that contain origin/main, plus a `bin` of stub commands that goes first on PATH.
const withOverlays = () => {
  newRepo();
  NodeFS.writeFileSync(NodePath.join(repo, "pnpm-lock.yaml"), "lock\n");
  git("add", "pnpm-lock.yaml");
  git("commit", "--quiet", "-m", "lockfile");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("branch", "overlay/a", "origin/main");
  git("branch", "overlay/b", "origin/main");
  const entry = { status: "synced", before: sha("overlay/a") };
  writeRun({
    steps: {
      preflight: { status: "ok" },
      plan: { status: "ok" },
      rebuild: { status: "ok" },
      "check-local": { status: "stale" },
    },
    overlays: { "overlay/a": { ...entry }, "overlay/b": { ...entry } },
  });
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(bin);
  const stub = (name, body) =>
    NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("pnpm", "mkdir -p node_modules");
  return { stub, path: { PATH: `${bin}:${env.PATH}` } };
};

describe("overlay enumeration", () => {
  it("leaves a leftover git-overlay staging branch out of plan's overlays", () => {
    newRepo();
    git("branch", "overlay/aaa", "origin/main");
    git("branch", STAGING, "origin/main");
    writeRun({ steps: { preflight: { status: "ok" } } });
    const r = upgrade(["plan"]);
    expect(r.code, r.err).toBe(0);
    expect(Object.keys(readState().overlays)).toEqual(["overlay/aaa"]);
  });

  it("still refuses preflight while a staging branch is left over", () => {
    newRepo();
    git("branch", "overlay/aaa", "origin/main");
    git("branch", STAGING, "origin/main");
    const r = upgrade(["preflight"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`unfinished git-overlay staging branches: ${STAGING}`);
  });
});

describe("branches with no entry in this run's state", () => {
  // overlay/new appears after the run's plan, so this run's state has no entry for it.
  const withNewOverlay = () => {
    newRepo();
    git("branch", "overlay/aaa", "origin/main");
    git("branch", "overlay/new", "origin/main");
    writeRun({
      steps: { preflight: { status: "ok" }, plan: { status: "ok" } },
      overlays: { "overlay/aaa": { status: "pending", before: sha("overlay/aaa") } },
    });
  };
  const missing = `overlay/new has no entry in this run's state (run ${RUN}); it was probably created after plan ran. Stop and report this to ember. Don't abandon the run or rerun plan.`;

  it("names the branch in intent instead of throwing a TypeError", () => {
    withNewOverlay();
    const r = upgrade(["intent"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(missing);
    expect(r.err).not.toContain("TypeError");
  });

  it("names the branch in sync instead of throwing a TypeError", () => {
    withNewOverlay();
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(NodePath.join(bin, "mise"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = upgrade(["sync"], { PATH: `${bin}:${env.PATH}` });
    expect(r.code).toBe(1);
    expect(r.err).toContain(missing);
    expect(r.err).not.toContain("TypeError");
  });
});

describe("sync when git-overlay stops", () => {
  // overlay/aaa is pending: upstream moves on after it branches off, so it lacks origin/main.
  // Returns the directory that holds the stub mise, which goes first on PATH.
  const withPendingOverlay = () => {
    newRepo();
    git("branch", "overlay/aaa", "origin/main");
    const upstream = git(
      "commit-tree",
      "origin/main^{tree}",
      "-p",
      "origin/main",
      "-m",
      "upstream",
    );
    git("update-ref", "refs/remotes/origin/main", upstream);
    writeRun({
      steps: { preflight: { status: "ok" }, plan: { status: "ok" } },
      overlays: { "overlay/aaa": { status: "pending", before: sha("overlay/aaa") } },
    });
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    return bin;
  };
  // Stands in for mise run sync: `body` is the shell it runs.
  const stubMise = (bin, body) => {
    NodeFS.writeFileSync(NodePath.join(bin, "mise"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const runSync = (bin) => upgrade(["sync"], { PATH: `${bin}:${env.PATH}` });

  it("names the staging branch it left behind and does not report partial progress", () => {
    const bin = withPendingOverlay();
    // git-overlay leaves its staging branch, then the sync task exits 3.
    stubMise(bin, `git branch ${STAGING} overlay/aaa\nexit 3`);
    const r = runSync(bin);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`git-overlay left ${STAGING}`);
    expect(r.out).not.toContain("Synced all but");
    expect(readState().steps.sync.status).toBe("failed");
  });

  it("stops on exit 3 with the task's own message when no staging branch is left", () => {
    const bin = withPendingOverlay();
    stubMise(
      bin,
      "echo 'ERROR: sync stopped: git-overlay exited 41 on overlay/aaa. The overlays after overlay/aaa were not attempted.'\nexit 3",
    );
    const r = runSync(bin);
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "sync stopped: git-overlay stopped on an overlay and left no staging branch",
    );
    expect(r.err).toContain("ERROR: sync stopped: git-overlay exited 41 on overlay/aaa");
    expect(r.out).not.toContain("Synced all but");
    expect(readState().steps.sync.status).toBe("failed");
  });

  it("keeps exit 1 on the conflict path, which lists the overlays that did not sync", () => {
    const bin = withPendingOverlay();
    stubMise(bin, "exit 1");
    const r = runSync(bin);
    expect(r.code).toBe(2);
    expect(r.out).toContain("Synced all but 1");
    expect(readState().steps.sync.status).toBe("partial");
  });
});

describe("commands that overlap", () => {
  it("keeps a note written while sync was running", () => {
    const { stub, path } = withOverlays();
    stub(
      "mise",
      `"${process.execPath}" "${NodePath.join(repo, "scripts/upgrade.mjs")}" note overlay/b "kept"`,
    );
    const r = upgrade(["sync"], path);
    expect(r.code, r.err).toBe(0);
    expect(readState().steps.sync.status).toBe("ok");
    expect(readState().notes.map((n) => n.text)).toEqual(["kept"]);
  });

  it.each([
    ["overlay/b", (state) => state.overlays["overlay/b"].check],
    ["local", (state) => (state.steps["check-local"].status === "stale" ? undefined : "recorded")],
  ])("discards a check of %s when the branch moved meanwhile", (branch, recorded) => {
    const { stub, path } = withOverlays();
    const moved = git("commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "fix");
    stub("mise", `git -C "${repo}" update-ref refs/heads/${branch} ${moved}`);
    const r = upgrade(["check", branch], path);
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain(`${branch} moved`);
    expect(recorded(readState())).toBeUndefined();
  });

  it("records the commit a check ran on", () => {
    const { stub, path } = withOverlays();
    stub("mise", "exit 0");
    const r = upgrade(["check", "overlay/b"], path);
    expect(r.code, r.err).toBe(0);
    expect(readState().overlays["overlay/b"].check).toMatchObject({
      status: "ok",
      commit: sha("overlay/b"),
    });
  });

  it("gives every request its own id when several arrive at once", async () => {
    newRepo();
    const texts = Array.from({ length: 8 }, (_, i) => `request ${i}`);
    const asks = texts.map((text) =>
      NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(repo, "scripts", "upgrade.mjs"), "ask", text],
        { cwd: repo, env: { ...env, T3_UPGRADE_DIR: NodePath.join(root, "upgrades") } },
      ),
    );
    await Promise.all(asks.map((p) => NodeEvents.once(p, "exit")));
    const inbox = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, "upgrades", "inbox.json"), "utf8"),
    );
    expect(inbox.requests.map((r) => r.text).sort()).toEqual(texts);
    expect(new Set(inbox.requests.map((r) => r.id)).size).toBe(8);
  });
});

describe("overlay worktrees", () => {
  const branchIn = (wt) => git("-C", wt, "branch", "--show-current");
  const holderOf = (branch) => {
    const wt = NodePath.join(root, "holder");
    git("worktree", "add", "--quiet", wt, branch);
    return wt;
  };
  // A commit made on the branch from elsewhere, which leaves its worktree on the old files.
  const moveBranch = (branch) => {
    const other = NodePath.join(root, "other");
    git("worktree", "add", "--quiet", "--detach", other, branch);
    NodeFS.writeFileSync(NodePath.join(other, "base.txt"), "moved\n");
    git("-C", other, "commit", "--quiet", "-am", "moved");
    git("update-ref", `refs/heads/${branch}`, git("-C", other, "rev-parse", "HEAD"));
  };

  it("fixed --unchanged gives the branch back and keeps the later steps", () => {
    const { path } = withOverlays();
    const wt = holderOf("overlay/a");
    expect(upgrade(["fix", "overlay/a"], path).code).toBe(0);
    expect(branchIn(wt)).toBe("");

    const plain = upgrade(["fixed", "overlay/a", "--note", "not ours"], path);
    expect(plain.code).toBe(1);
    expect(plain.err).toContain("fixed overlay/a --unchanged --note");

    const r = upgrade(["fixed", "overlay/a", "--unchanged", "--note", "not ours"], path);
    expect(r.code, r.err).toBe(0);
    expect(branchIn(wt)).toBe("overlay/a");
    const state = readState();
    expect(state.overlays["overlay/a"].heldBy).toBeUndefined();
    expect(state.overlays["overlay/a"].fixes).toBeUndefined();
    expect(state.steps.rebuild.status).toBe("ok");
    expect(state.notes.map((n) => n.text)).toEqual(["not ours"]);
  });

  it("fixed --unchanged refuses a branch that has new commits", () => {
    const { path } = withOverlays();
    moveBranch("overlay/a");
    const r = upgrade(["fixed", "overlay/a", "--unchanged", "--note", "nothing"], path);
    expect(r.code).toBe(1);
    expect(r.err).toContain("1 new commit");
  });

  it.each([["sync"], ["fix", "overlay/a"]])("%s refreshes a stale worktree first", (...args) => {
    const { stub, path } = withOverlays();
    stub("mise", "exit 0");
    const wt = holderOf("overlay/a");
    const held = git("rev-parse", "overlay/a^{tree}");
    moveBranch("overlay/a");
    const r = upgrade(args, path);
    expect(r.code, r.err).toBe(0);
    expect(git("-C", wt, "status", "--porcelain")).toBe("");
    expect(readState().notes[0].text).toContain(held);
  });

  it("preflight refreshes a stale worktree and lists one the last run left detached", () => {
    const { stub, path } = withOverlays();
    stub("mise", "exit 0");
    const wt = holderOf("overlay/a");
    moveBranch("overlay/a");
    writeRun({
      status: "verified",
      overlays: { "overlay/b": { status: "synced", heldBy: "/worktrees/b" } },
    });
    const upstream = git("commit-tree", "local^{tree}", "-p", "local", "-m", "upstream");
    for (const remote of ["origin", "fork"]) {
      const dir = NodePath.join(root, `${remote}.git`);
      git("init", "--quiet", "--bare", dir);
      git("remote", "add", remote, dir);
      git("push", "--quiet", remote, `${upstream}:refs/heads/main`, "local");
    }
    const r = upgrade(["preflight"], {
      ...path,
      T3_RUNTIME_DIR: NodePath.join(root, "runtime"),
      T3_DROID_BIN: NodePath.join(root, "no-droid"),
    });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`refreshed ${NodeFS.realpathSync(wt)}`);
    expect(git("-C", wt, "status", "--porcelain")).toBe("");
    expect(r.out).toContain("git -C /worktrees/b switch overlay/b");
    const id = NodeFS.readFileSync(NodePath.join(root, "upgrades", "current"), "utf8").trim();
    expect(id).not.toBe(RUN);
    expect(NodeFS.readFileSync(NodePath.join(root, "upgrades", id, "report.md"), "utf8")).toContain(
      "refreshed",
    );
  });
});
