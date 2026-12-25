#!/usr/bin/env node
// Usage: upgrade-merges.mjs [base=upgrade/main|origin/main] [tip=local]; exits 1 on a dropped side.
// Every line either parent of a merge added must survive it, unless the other parent changed the
// line it replaced. Only files that differ from git's own merge (--remerge-diff) can lose one.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// The rebuild writes these from the merged source afterwards. The budget is measured, so neither
// side's numbers survive; the catalogs are regenerated, so a line only has to be back by the tip.
const MEASURED = "apps/server/src/provider/agentContextBudget.json";
const REGENERATED = /^apps\/[^/]+\/src\/i18n\/translations\/[^/]+\.json$/;
const SHOWN = 5;

const run = (cwd, args) =>
  NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
const git = (cwd, ...args) => {
  const r = run(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout;
};
const names = (text) => text.split("\0").filter(Boolean);
// A file the commit does not have reads as empty.
const blob = (cwd, commit, path) => {
  const r = run(cwd, ["rev-parse", "-q", "--verify", `${commit}:${path}`]);
  return r.status === 0 ? r.stdout.trim() : null;
};
const text = (cwd, id) => (id ? git(cwd, "cat-file", "blob", id) : "");
const lines = (value) => value.split("\n");
// Spacing and trailing commas move when two sides are joined, as when a table is re-padded.
const same = (line) => line.trim().replace(/\s+/g, " ").replace(/,$/, "");
const meaningful = (line) => /[\p{L}\p{N}]/u.test(line);

// The changed ranges from blob `a` to blob `b`, as 0-based [start, end) line indexes.
function hunks(cwd, a, b) {
  if (a === b) return [];
  // A missing side has no blob to diff: every line of the other one came or went.
  if (!a || !b) {
    const all = [0, lines(text(cwd, a ?? b).replace(/\n$/, "")).length];
    return [a ? { from: all, to: [0, 0] } : { from: [0, 0], to: all }];
  }
  const out = git(cwd, "diff", "-U0", "--no-color", "--histogram", "--text", a, b);
  return [...out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
    const range = (start, count = "1") => {
      // An empty range names the line before it; a non-empty one its first line.
      const from = Number(count) === 0 ? Number(start) : Number(start) - 1;
      return [from, from + Number(count)];
    };
    return { from: range(m[1], m[2]), to: range(m[3], m[4]) };
  });
}

// Whether the other side's hunk deletes or changes this side's replaced base lines. For a pure
// insertion (an empty range), whether it removed the lines on both sides of that point.
const touches = ([start, end], other) => {
  const [from, to] = other.from;
  if (from === to) return false;
  return start === end ? from < start && start < to : from < end && start < to;
};

// The lines `side` added on top of `base` that `merged` lost.
function lost(cwd, base, side, other, merged, fallback) {
  const added = hunks(cwd, base, side);
  if (!added.length || side === merged) return [];
  const otherHunks = hunks(cwd, base, other);
  const sideLines = lines(text(cwd, side));
  const mergedLines = lines(text(cwd, merged));
  const gone = new Set();
  // A line that moved or was re-indented shows as removed here and added there.
  const moved = new Map();
  for (const { from, to } of hunks(cwd, side, merged)) {
    for (let i = from[0]; i < from[1]; i++) gone.add(i);
    for (const line of mergedLines.slice(to[0], to[1]))
      moved.set(same(line), (moved.get(same(line)) ?? 0) + 1);
  }
  for (const line of fallback) moved.set(line, Infinity);
  const dropped = [];
  for (const { from, to } of added) {
    const missing = [];
    for (let i = to[0]; i < to[1]; i++) {
      if (!gone.has(i) || !meaningful(sideLines[i])) continue;
      const left = moved.get(same(sideLines[i])) ?? 0;
      if (left > 0) moved.set(same(sideLines[i]), left - 1);
      else missing.push({ line: i + 1, text: sideLines[i] });
    }
    // As many lines as the other side also changed may be rewritten together with them. More
    // than that means lines this side only added went too.
    let contested = 0;
    for (let i = from[0]; i < from[1]; i++)
      if (otherHunks.some((h) => touches([i, i + 1], h))) contested++;
    if (from[0] === from[1] && otherHunks.some((h) => touches(from, h))) continue;
    if (missing.length > contested) dropped.push(...missing);
  }
  return dropped;
}

// Each side's renames, so a moved file is compared with the path it had before.
const renames = (cwd, base, side) => {
  const out = names(git(cwd, "diff", "--name-status", "-z", "-M", "--diff-filter=R", base, side));
  const map = new Map();
  for (let i = 0; i + 2 < out.length; i += 3) map.set(out[i + 2], out[i + 1]);
  return map;
};

const overlayOf = (cwd, commit) => {
  const branch = git(
    cwd,
    "for-each-ref",
    "--points-at",
    commit,
    "--format=%(refname:short)",
    "refs/heads/overlay/",
  ).split("\n")[0];
  return branch || git(cwd, "log", "-1", "--format=%s", commit).trim();
};

// What was lost, not where: the same resolution replayed on a newer upstream matches again.
export const fingerprint = (p) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        p.overlay,
        p.path,
        p.dropped.length ? p.dropped.map((d) => same(d.text)) : p.merge,
      ]),
    )
    .digest("hex");

export const reviewedFile = (upgrades) => NodePath.join(upgrades, "reviewed-merges.json");
export const readReviewed = (upgrades) => {
  const file = reviewedFile(upgrades);
  return NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
};

export function verifyMerges(cwd, base, tip, reviewed = {}) {
  const merges = git(cwd, "rev-list", "--merges", "--first-parent", "--reverse", `${base}..${tip}`)
    .split("\n")
    .filter(Boolean);
  const problems = [];
  const earlier = [];
  for (const merge of merges) {
    const [p1, p2, ...more] = git(cwd, "log", "-1", "--format=%P", merge).trim().split(" ");
    const overlay = overlayOf(cwd, p2);
    if (more.length) {
      problems.push({ overlay, merge, path: "-", side: "octopus merge, not checked", dropped: [] });
      continue;
    }
    const ancestor = git(cwd, "merge-base", p1, p2).trim();
    const resolved = names(
      git(cwd, "show", "--remerge-diff", "--name-only", "--no-renames", "-z", "--format=", merge),
    );
    if (resolved.length) {
      const renamed = [renames(cwd, ancestor, p1), renames(cwd, ancestor, p2)];
      for (const path of resolved) {
        if (path === MEASURED) continue;
        const old = renamed[0].get(path) ?? renamed[1].get(path) ?? path;
        const before = blob(cwd, ancestor, old);
        const sides = [p1, p2].map((p, i) => blob(cwd, p, renamed[i].has(path) ? path : old));
        // A side that renamed the file has it under the new path.
        sides.forEach((id, i) => (sides[i] = id ?? blob(cwd, [p1, p2][i], path)));
        const merged = blob(cwd, merge, path);
        const fallback = REGENERATED.test(path)
          ? lines(text(cwd, blob(cwd, tip, path))).map(same)
          : [];
        [p1, p2].forEach((_, i) => {
          const dropped = lost(cwd, before, sides[i], sides[1 - i], merged, fallback);
          if (!dropped.length) return;
          const from =
            i === 1
              ? `${overlay} (the overlay being merged)`
              : `local before it (${
                  earlier
                    .filter((e) => e.files.has(path) || e.files.has(old))
                    .map((e) => e.overlay)
                    .join(", ") || "upstream"
                })`;
          problems.push({ overlay, merge, path, side: from, dropped });
        });
      }
    }
    earlier.push({
      overlay,
      files: new Set(names(git(cwd, "diff", "--name-only", "-z", ancestor, p2))),
    });
  }
  const open = problems.filter((p) => !(fingerprint(p) in reviewed));
  return { merges: merges.length, problems: open, reviewed: problems.length - open.length };
}

export function formatProblems({ merges, problems, reviewed }) {
  const earlier = reviewed ? `, ${reviewed} drop(s) reviewed earlier` : "";
  if (!problems.length)
    return `verify-merges: ${merges} merge(s), no ${reviewed ? "new " : ""}side dropped${earlier}\n`;
  const out = [`verify-merges: ${problems.length} problem(s) in ${merges} merge(s)${earlier}`];
  for (const p of problems) {
    out.push("", `${p.overlay} (merge ${p.merge.slice(0, 10)}): ${p.path}`);
    out.push(`  ${p.dropped.length} line(s) dropped from ${p.side}`);
    for (const d of p.dropped.slice(0, SHOWN)) out.push(`    ${d.line}: ${d.text.slice(0, 160)}`);
    if (p.dropped.length > SHOWN) out.push(`    ... ${p.dropped.length - SHOWN} more`);
    if (p.path !== "-")
      out.push(`  see: git show --remerge-diff ${p.merge.slice(0, 10)} -- ${p.path}`);
  }
  return `${out.join("\n")}\n`;
}

if (
  process.argv[1] &&
  NodeURL.pathToFileURL(NodeFS.realpathSync(process.argv[1])).href === import.meta.url
) {
  const cwd = process.cwd();
  try {
    const base =
      process.argv[2] ??
      (run(cwd, ["rev-parse", "-q", "--verify", "refs/remotes/upgrade/main"]).status === 0
        ? "upgrade/main"
        : "origin/main");
    const upgrades =
      process.env.T3_UPGRADE_DIR ??
      NodePath.join(
        process.env.T3_RUNTIME_DIR ?? NodePath.join(NodeOS.homedir(), ".t3/code"),
        "upgrades",
      );
    const result = verifyMerges(cwd, base, process.argv[3] ?? "local", readReviewed(upgrades));
    process.stdout.write(formatProblems(result));
    process.exitCode = result.problems.length ? 1 : 0;
  } catch (error) {
    console.error(`verify-merges could not run: ${error.message}`);
    process.exitCode = 2;
  }
}
