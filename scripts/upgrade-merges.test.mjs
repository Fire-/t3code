import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

// The merge check, run by hand as its own command in a throwaway repository.
const SCRIPT = NodePath.join(import.meta.dirname, "upgrade-merges.mjs");
const env = { ...process.env };
for (const k of ["GIT_CONFIG_PARAMETERS", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"])
  delete env[k];
env.GIT_CONFIG_GLOBAL = "/dev/null";
env.GIT_CONFIG_SYSTEM = "/dev/null";

let repo = null;
const spawnGit = (...args) =>
  NodeChildProcess.spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
const git = (...args) => {
  const r = spawnGit(...args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const write = (file, lines) => {
  const path = NodePath.join(repo, file);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, `${lines.join("\n")}\n`);
};
const commit = (message) => {
  git("add", "-A", ".");
  git("commit", "--quiet", "-m", message);
};

const BASE = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
const replace = (at, ...lines) => BASE.toSpliced(at, 1, ...lines);
const insert = (at, ...lines) => BASE.toSpliced(at, 0, ...lines);

const overlay = (name, change) => {
  git("checkout", "--quiet", "-b", `overlay/${name}`, "main");
  change();
  commit(name);
  git("checkout", "--quiet", "local");
};
// Merges an overlay into local; `resolve` writes the files of the merge commit by hand.
const merge = (name, resolve) => {
  const r = spawnGit("merge", "--no-ff", "--no-commit", `overlay/${name}`);
  if (!resolve) expect(r.status, r.stdout).toBe(0);
  else resolve();
  commit(`Merge branch 'overlay/${name}' into local`);
};
const verify = () => {
  const r = NodeChildProcess.spawnSync(process.execPath, [SCRIPT, "main", "local"], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
// Two overlays change the same file; `resolution` is what the second merge commits.
const conflict = (first, second, resolution) => {
  overlay("aaa", () => write("code.txt", first));
  overlay("bbb", () => write("code.txt", second));
  merge("aaa");
  merge("bbb", () => write("code.txt", resolution));
  return verify();
};

beforeEach(() => {
  repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upgrade-merges-test-"));
  git("init", "--quiet", "-b", "main");
  // Keeps the checks off the real list of reviewed drops.
  env.T3_UPGRADE_DIR = NodePath.join(repo, ".git", "upgrades");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  write("code.txt", BASE);
  commit("base");
  git("branch", "local");
});
afterEach(() => NodeFS.rmSync(repo, { recursive: true, force: true }));

describe("upgrade-merges", () => {
  it("passes merges git made itself", () => {
    overlay("aaa", () => write("code.txt", replace(1, "TWO")));
    overlay("bbb", () => write("code.txt", replace(6, "SEVEN")));
    merge("aaa");
    merge("bbb");
    expect(verify()).toEqual({ code: 0, out: "verify-merges: 2 merge(s), no side dropped\n" });
  });

  it("reports a resolution that dropped the overlay being merged", () => {
    const r = conflict(insert(4, "from aaa"), insert(4, "from bbb"), insert(4, "from aaa"));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("overlay/bbb (merge ");
    expect(r.out).toContain("): code.txt\n  1 line(s) dropped from overlay/bbb");
    expect(r.out).toContain("    5: from bbb");
  });

  it("reports a resolution that dropped an earlier overlay, and names it", () => {
    const r = conflict(insert(4, "from aaa"), insert(4, "from bbb"), insert(4, "from bbb"));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("1 line(s) dropped from local before it (overlay/aaa)");
  });

  it("passes a resolution that keeps both, or rewrites the line both changed", () => {
    const both = conflict(
      insert(4, "from aaa"),
      insert(4, "from bbb"),
      insert(4, "from aaa", "from bbb"),
    );
    expect(both.code, both.out).toBe(0);
    git("reset", "--quiet", "--hard", "main");
    git("branch", "--quiet", "-D", "overlay/aaa", "overlay/bbb");
    const rewritten = conflict(
      replace(3, "four aaa"),
      replace(3, "four bbb"),
      replace(3, "four aaa bbb"),
    );
    expect(rewritten.code, rewritten.out).toBe(0);
  });

  it("reports new lines that went along with a line both sides changed", () => {
    const r = conflict(
      replace(3, "four aaa"),
      replace(3, "four bbb", "new in bbb", "also new in bbb"),
      replace(3, "four aaa"),
    );
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("3 line(s) dropped from overlay/bbb");
  });

  it("passes a kept line whose spacing changed", () => {
    const r = conflict(
      insert(4, "from aaa"),
      insert(4, "| from   bbb |"),
      insert(4, "from aaa", "| from bbb     |"),
    );
    expect(r.code, r.out).toBe(0);
  });

  it("allows losing a line the other side deleted", () => {
    const r = conflict(BASE.toSpliced(2, 3), replace(3, "four bbb"), BASE.toSpliced(2, 3));
    expect(r.code, r.out).toBe(0);
  });

  it("reports a side dropped from a file that merged cleanly", () => {
    overlay("aaa", () => write("other.txt", ["kept by aaa"]));
    overlay("bbb", () => write("code.txt", replace(1, "TWO")));
    merge("aaa");
    merge("bbb", () => git("rm", "--quiet", "other.txt"));
    const r = verify();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("other.txt\n  1 line(s) dropped from local before it (overlay/aaa)");
  });

  it("follows a file one side renamed", () => {
    overlay("aaa", () => git("mv", "code.txt", "moved.txt"));
    overlay("bbb", () => write("code.txt", replace(3, "four", "from bbb")));
    merge("aaa");
    merge("bbb", () => write("moved.txt", BASE));
    const r = verify();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("moved.txt\n  1 line(s) dropped from overlay/bbb");
  });

  it("leaves the measured budget alone", () => {
    const file = "apps/server/src/provider/agentContextBudget.json";
    write(file, ["100"]);
    commit("budget");
    git("checkout", "--quiet", "local");
    git("merge", "--quiet", "--ff-only", "main");
    overlay("aaa", () => write(file, ["110"]));
    overlay("bbb", () => write(file, ["105"]));
    merge("aaa");
    merge("bbb", () => write(file, ["115"]));
    expect(verify().code).toBe(0);
  });

  it("exits 2 when it cannot run", () => {
    git("branch", "--quiet", "-D", "local");
    expect(verify().code).toBe(2);
  });
});

// The warn-only task that `mise run update` and `mise run upgrade` run after rebuild-local.
describe("warn-merges task", () => {
  const MISE = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../.mise.toml"), "utf8");
  const task = (name) => MISE.slice(MISE.indexOf(`[tasks.${name}]`));
  const warn = () => {
    NodeFS.mkdirSync(NodePath.join(repo, "scripts"), { recursive: true });
    NodeFS.copyFileSync(SCRIPT, NodePath.join(repo, "scripts/upgrade-merges.mjs"));
    git("update-ref", "refs/remotes/origin/main", "main");
    const run = task("warn-merges").split("run = '''\n")[1].split("\n'''")[0];
    const r = NodeChildProcess.spawnSync("sh", ["-c", run], { cwd: repo, encoding: "utf8", env });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it("says nothing when no side was dropped", () => {
    overlay("aaa", () => write("code.txt", replace(1, "TWO")));
    merge("aaa");
    expect(warn()).toEqual({ code: 0, out: "" });
  });

  it("prints the report and how to accept it, and still succeeds", () => {
    conflict(insert(4, "from aaa"), insert(4, "from bbb"), insert(4, "from aaa"));
    const r = warn();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 line(s) dropped from overlay/bbb");
    expect(r.out).toContain("accept verify-merges --note");
  });

  it("runs right after rebuild-local in update and upgrade", () => {
    for (const name of ["update", "upgrade"])
      expect(task(name).split("\n[tasks.")[0]).toContain(
        "mise run rebuild-local && mise run warn-merges && ",
      );
  });
});
