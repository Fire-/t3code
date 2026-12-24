import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

// The rebuild-local task from .mise.toml, run as bash in a throwaway checkout. Stub pnpm and
// mise, the commit hook, and the catalog script all write to one log, so a test reads the order.
const MISE = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../.mise.toml"), "utf8");
const REBUILD = (() => {
  const start = MISE.indexOf("[tasks.rebuild-local]");
  const open = MISE.indexOf('run = """\n', start);
  const close = MISE.indexOf('\n"""', open);
  if (start < 0 || open < 0 || close < 0)
    throw new Error("no [tasks.rebuild-local] run block in .mise.toml");
  return MISE.slice(open + 'run = """\n'.length, close + 1);
})();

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

const spawnGit = (...args) =>
  NodeChildProcess.spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
const git = (...args) => {
  const r = spawnGit(...args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const write = (file, text, options) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text, options);
};
const logFile = () => NodePath.join(root, "log");
const log = () =>
  NodeFS.existsSync(logFile()) ? NodeFS.readFileSync(logFile(), "utf8").trim().split("\n") : [];

// An overlay branched off origin/main with these files.
const overlay = (name, files) => {
  git("checkout", "--quiet", "-b", `overlay/${name}`, "origin/main");
  for (const [file, text] of Object.entries(files)) write(NodePath.join(repo, file), text);
  git("add", ".");
  git("commit", "--quiet", "--no-verify", "-m", name);
  git("checkout", "--quiet", "local");
};

const rebuild = (extra = {}) => {
  const r = NodeChildProcess.spawnSync("bash", ["-c", REBUILD], {
    cwd: repo,
    encoding: "utf8",
    env: { ...env, PATH: `${NodePath.join(root, "bin")}:${env.PATH}`, LOG: logFile(), ...extra },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

// Resolves by hand, once, every conflict a rebuild meets, so rerere replays them later.
const teachRerere = () => {
  git("reset", "--quiet", "--hard", "origin/main");
  for (const b of git("branch", "--list", "overlay/*", "--format=%(refname:short)").split("\n")) {
    if (spawnGit("merge", b, "--no-edit").status === 0) continue;
    write(NodePath.join(repo, "shared.txt"), `resolved with ${b}\n`);
    git("add", "shared.txt");
    git("commit", "--quiet", "--no-verify", "--no-edit");
  }
};

// overlay/aaa changes the lockfile and conflicts with overlay/bbb.
beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-rebuild-test-"));
  repo = NodePath.join(root, "repo");
  const bin = (name, body) =>
    write(NodePath.join(root, "bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  bin(
    "pnpm",
    'echo "${VIA:-}$1 $(cat pnpm-lock.yaml)" >> "$LOG"\n[ "$(grep -c install "$LOG")" -gt "${FAILING_INSTALLS:-0}" ]',
  );
  bin("mise", 'if [ "$1" = x ]; then shift 2; VIA="mise " exec "$@"; fi');
  write(NodePath.join(root, "hooks/pre-commit"), '#!/bin/bash\necho commit >> "$LOG"\n', {
    mode: 0o755,
  });
  NodeFS.mkdirSync(repo);
  git("init", "--quiet", "-b", "local");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@example.com"],
    ["core.hooksPath", NodePath.join(root, "hooks")],
    ["rerere.enabled", "true"],
    ["rerere.autoupdate", "true"],
  ])
    git("config", key, value);
  write(NodePath.join(repo, "shared.txt"), "base\n");
  write(NodePath.join(repo, "pnpm-lock.yaml"), "lock 1\n");
  write(NodePath.join(repo, "scripts/regenerate-catalogs.sh"), 'echo catalogs >> "$LOG"\n');
  git("add", ".");
  git("commit", "--quiet", "--no-verify", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  overlay("aaa", { "shared.txt": "aaa\n", "pnpm-lock.yaml": "lock 2\n" });
  overlay("bbb", { "shared.txt": "bbb\n" });
});

afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("rebuild-local task", () => {
  it("installs the merged lockfile before a merge commit runs the hook", () => {
    teachRerere();
    const r = rebuild();
    expect(r.code, r.out).toBe(0);
    expect(log()).toEqual(["install lock 2", "commit", "catalogs"]);
  });

  it("installs once when no later overlay changes what is installed", () => {
    overlay("ccc", { "shared.txt": "ccc\n" });
    teachRerere();
    const r = rebuild();
    expect(r.code, r.out).toBe(0);
    expect(log()).toEqual(["install lock 2", "commit", "commit", "catalogs"]);
  });

  it("installs again before the catalogs, with the toolchain an overlay brought", () => {
    overlay("ccc", { "pnpm-lock.yaml": "lock 3\n", ".mise.toml": "" });
    git("checkout", "--quiet", "overlay/ccc");
    git("merge", "--quiet", "-X", "ours", "--no-edit", "overlay/aaa");
    git("checkout", "--quiet", "local");
    teachRerere();
    const r = rebuild();
    expect(r.code, r.out).toBe(0);
    expect(log()).toEqual(["install lock 2", "commit", "mise install lock 3", "catalogs"]);
  });

  it("stops on a new conflict without installing, and leaves the files as they are", () => {
    const r = rebuild();
    expect(r.code).not.toBe(0);
    expect(log()).toEqual([]);
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("shared.txt");
  });

  it("lets the hook decide when an install between merges fails", () => {
    teachRerere();
    const r = rebuild({ FAILING_INSTALLS: "1" });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("WARNING: pnpm install failed");
    expect(log()).toEqual(["install lock 2", "commit", "install lock 2", "catalogs"]);
  });

  it("stops before the catalogs when the last install fails", () => {
    teachRerere();
    const r = rebuild({ FAILING_INSTALLS: "9" });
    expect(r.code).not.toBe(0);
    expect(log()).toEqual(["install lock 2", "commit", "install lock 2"]);
  });
});
