#!/usr/bin/env node
// Keeps apps/server/src/provider/agentContextBudget.json out of rebuild-local's way. Several
// overlays change it, and only AgentContextBudget.test.ts knows the right numbers.
//   add              resolve its merge conflict with ours + theirs - base, so the merge commits
//   measure <base>   once every overlay is merged, write what the test measures and commit it
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { newTempHome, sandboxArgv } from "./upgrade-sandbox.mjs";

const FILE = "apps/server/src/provider/agentContextBudget.json";
const TEST = "apps/server/src/provider/AgentContextBudget.test.ts";
// Only this assertion: the file's other tests say nothing about the numbers.
const CASE = "agent context matches the committed budget";
const COMMIT = NodeURL.fileURLToPath(new URL("git-commit-retry.sh", import.meta.url));

const run = (cmd, args, env = process.env) => {
  const r = NodeChildProcess.spawnSync(cmd, args, { encoding: "utf8", env, maxBuffer: 1 << 30 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
const git = (...args) => {
  const r = run("git", args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.out}`);
  return r.out;
};
const write = (budget) => NodeFS.writeFileSync(FILE, `${JSON.stringify(budget, null, 2)}\n`);

function add() {
  // Stages 1, 2 and 3 of a conflicted path: the merge base, ours, theirs.
  const [base, ours, theirs] = [1, 2, 3].map((stage) =>
    JSON.parse(git("show", `:${stage}:${FILE}`)),
  );
  const keys = Object.keys({ ...ours, ...theirs });
  const sum = keys.map((key) => [key, ours[key] + theirs[key] - base[key]]);
  if (!sum.every(([, value]) => Number.isInteger(value)))
    throw new Error(`${FILE}: a key is not a number on every side, so resolve it by hand`);
  write(Object.fromEntries(sum));
  git("add", FILE);
  console.log(`${FILE}: added both sides' changes; measured again after the last merge`);
}

function test() {
  const home = newTempHome();
  try {
    const [bin, ...args] = sandboxArgv(
      process.cwd(),
      "node_modules/.bin/vp",
      ["test", "run", TEST, "-t", CASE],
      {
        home,
      },
    );
    const r = run(bin, args, { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" });
    return { code: r.code, out: NodeUtil.stripVTControlCharacters(r.out) };
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}

function measure(base) {
  // Untouched by every overlay, the file is upstream's and CI already holds it to the test.
  if (run("git", ["diff", "--quiet", base, "HEAD", "--", FILE]).code === 0) return;
  const first = test();
  if (first.code === 0) return console.log(`${FILE}: matches what the test measures`);

  const budget = JSON.parse(NodeFS.readFileSync(FILE, "utf8"));
  // The `+` lines of the failed assertion's diff are the received, that is measured, values.
  let found = 0;
  for (const [, key, value] of first.out.matchAll(/^\s*\+\s+"(\w+)": (\d+),?$/gm)) {
    if (!(key in budget)) continue;
    budget[key] = Number(value);
    found++;
  }
  if (!found) throw new Error(`${TEST} failed without printing measured values:\n${first.out}`);
  write(budget);
  const second = test();
  if (second.code !== 0) {
    git("checkout", "--", FILE);
    throw new Error(`${TEST} still fails with the values it printed:\n${second.out}`);
  }
  git("add", FILE);
  const msg = "chore(agents): measure the context budget after overlay merges";
  const commit = run("bash", [COMMIT, "-m", msg]);
  if (commit.code !== 0) throw new Error(`git commit -m "${msg}" failed:\n${commit.out}`);
  console.log(`${FILE}: wrote the measured values ${JSON.stringify(budget)}`);
}

const [command, base] = process.argv.slice(2);
try {
  if (command === "add") add();
  else if (command === "measure" && base) measure(base);
  else throw new Error("Usage: upgrade-budget.mjs add | measure <base>");
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}
