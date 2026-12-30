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

// A throwaway HOME for one sandboxed command, under the temp dir the sandbox already
// allows: tests building paths under the user's home and tools reading real dotfiles
// get a clean home, and nothing written there survives the command.
export const newTempHome = (tmpdir = defaultTmpdir()) =>
  NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(tmpdir), "upgrade-home-"));

// Checks and tests run inside mise's write sandbox: only the checkout, the system
// temp dir, and pnpm's cache are writable. HOME is set after the `--`, never in mise's
// own environment, or mise would resolve its tools against the throwaway home.
export const sandboxArgv = (checkout, cmd, args, { home, tmpdir = defaultTmpdir() } = {}) => {
  if (!home) throw new Error("sandboxArgv: a throwaway home is required");
  // Real cache and browsers under the real home: pnpm must reuse its cache instead of
  // re-downloading it into the throwaway home (it writes only its cache, not the
  // store), and playwright must find the installed browsers. env drops
  // GIT_CONFIG_PARAMETERS: an injected hooksPath cannot work inside the sandbox.
  const userHome = NodeOS.homedir();
  const pnpmCache = NodePath.join(userHome, "Library", "Caches", "pnpm");
  // macOS's $TMPDIR goes through the /var symlink. A test that compares a temp path with
  // its real path would see two spellings, so the command gets the real one.
  const realTmpdir = NodeFS.realpathSync(tmpdir);
  return [
    "mise",
    "x",
    "--deny-write",
    `--allow-write=${checkout}`,
    `--allow-write=${realTmpdir}`,
    `--allow-write=${pnpmCache}`,
    "--",
    "env",
    "-u",
    "GIT_CONFIG_PARAMETERS",
    `HOME=${home}`,
    `TMPDIR=${realTmpdir}`,
    `PLAYWRIGHT_BROWSERS_PATH=${NodePath.join(userHome, "Library", "Caches", "ms-playwright")}`,
    `pnpm_config_cache_dir=${pnpmCache}`,
    cmd,
    ...args,
  ];
};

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
