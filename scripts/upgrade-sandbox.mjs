// The write sandbox that upgrade checks and tests run in, and the file-list guard
// that keeps an empty expansion (a glob that matched nothing, inside `$(ls ...)`)
// from reaching vitest. Kept out of upgrade.mjs so tests can import these without
// starting an upgrade run.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The default tmpdir: macOS's $TMPDIR sits under /var/folders, which --deny-write
// does not allow, so it gets its own entry.
const defaultTmpdir = () => process.env.TMPDIR ?? NodeOS.tmpdir();

// Checks and tests run inside mise's write sandbox: only the checkout and the
// system temp dir are writable, so a test cannot write anywhere else on the
// machine. The network stays open because browser tests need it.
export const sandboxArgv = (checkout, cmd, args, tmpdir = defaultTmpdir()) => [
  "mise",
  "x",
  "--deny-write",
  `--allow-write=${checkout}`,
  `--allow-write=${tmpdir}`,
  "--",
  cmd,
  ...args,
];

// vitest with no file arguments runs every test file in the suite, which is what a
// glob that matched nothing becomes inside `$(ls ...)` in the agent's shell. A
// literal unmatched glob (zsh, bash 3.2) is refused too. Returns the reason, or null
// when every entry is an existing regular file of the checkout.
export const badTestFiles = (checkout, files) => {
  if (!files.length) return "no test files given";
  const missing = files.filter((f) => {
    try {
      return !NodeFS.statSync(NodePath.resolve(checkout, f)).isFile();
    } catch {
      return true;
    }
  });
  return missing.length ? `not an existing file in ${checkout}: ${missing.join(", ")}` : null;
};
