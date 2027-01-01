// The part of the upgrade inbox that can run without a run or the real checkout:
// whether a request's `after` condition is met, and how the listing describes it.
// See UPGRADING.md's Requests section; the tests stand in a temp repo for the
// main checkout.
import * as NodeChildProcess from "node:child_process";

const git = (cwd, ...args) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 20,
  });

// True when a commit on origin/main's message contains the text, so preflight may
// take the request that waits for it. -F matches the text literally, and a missing
// origin/main ref just means not met yet.
export const afterMet = (checkout, text, ref = "origin/main") => {
  const r = git(checkout, "log", ref, "-1", "--format=%H", "-F", `--grep=${text}`);
  return r.status === 0 && r.stdout.trim() !== "";
};

// Splits `--after <one argument>` out of an ask argument list (the shell quotes
// the condition into one argument). `after` is null without the flag and "" when
// it has no value, so ask can refuse a condition with no text.
export const splitAfter = (args) => {
  const i = args.indexOf("--after");
  if (i === -1) return { args, after: null };
  const value = args[i + 1];
  const ok = value !== undefined && !value.startsWith("--");
  return {
    args: args.filter((a, j) => j !== i && !(ok && j === i + 1)),
    after: ok ? value.trim() : "",
  };
};

export const waitsOn = (text) => `waits for "${text}" on origin/main`;
