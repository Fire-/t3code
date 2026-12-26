import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { badTestFiles, newTempHome, sandboxArgv } from "./upgrade-sandbox.mjs";

// This file sits in scripts/, so it doubles as the existing file the guards pass.
const checkout = import.meta.dirname;
const realTmpdir = process.env.TMPDIR;
// Paths under the real home the sandbox must still reach (read-only for playwright,
// read-write for pnpm's cache). Computed here the same way sandboxArgv does, so the
// expectations follow whatever home this machine has.
const tmpdir = NodeFS.realpathSync(process.env.TMPDIR ?? NodeOS.tmpdir());
const pnpmCache = NodePath.join(NodeOS.homedir(), "Library", "Caches", "pnpm");
const playwrightBrowsers = NodePath.join(NodeOS.homedir(), "Library", "Caches", "ms-playwright");

let linkedRoot = null;
// A real temp dir and a symlink to it, the shape of macOS's /var/folders $TMPDIR.
const linkedTmpdir = () => {
  linkedRoot = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sandbox-link-")),
  );
  const real = NodePath.join(linkedRoot, "real");
  const link = NodePath.join(linkedRoot, "link");
  NodeFS.mkdirSync(real);
  NodeFS.symlinkSync(real, link);
  return { real, link };
};

afterEach(() => {
  if (linkedRoot) NodeFS.rmSync(linkedRoot, { recursive: true, force: true });
  linkedRoot = null;
  if (realTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmpdir;
});

describe("sandboxArgv", () => {
  it("wraps the command in mise's write sandbox over the checkout and the temp dir", () => {
    expect(
      sandboxArgv("/checkout", "vp", ["test", "run", "a.test.ts"], { home: "/fake-home" }),
    ).toEqual([
      "mise",
      "x",
      "--deny-write",
      "--allow-write=/checkout",
      `--allow-write=${tmpdir}`,
      `--allow-write=${pnpmCache}`,
      "--",
      "env",
      "-u",
      "GIT_CONFIG_PARAMETERS",
      "HOME=/fake-home",
      `TMPDIR=${tmpdir}`,
      `PLAYWRIGHT_BROWSERS_PATH=${playwrightBrowsers}`,
      `pnpm_config_cache_dir=${pnpmCache}`,
      "vp",
      "test",
      "run",
      "a.test.ts",
    ]);
  });

  it("starts with the mise binary, so logged() spawns `mise x --deny-write ...`", () => {
    // The same destructure loggedSandboxed does before handing this to logged().
    const [bin, ...rest] = sandboxArgv("/checkout", "vp", ["test", "run", "a.test.ts"], {
      home: "/fake-home",
    });
    expect(bin).toBe("mise");
    expect(rest).toEqual([
      "x",
      "--deny-write",
      "--allow-write=/checkout",
      expect.stringMatching(/^--allow-write=/),
      `--allow-write=${pnpmCache}`,
      "--",
      "env",
      "-u",
      "GIT_CONFIG_PARAMETERS",
      "HOME=/fake-home",
      `TMPDIR=${tmpdir}`,
      expect.stringMatching(/^PLAYWRIGHT_BROWSERS_PATH=/),
      expect.stringMatching(/^pnpm_config_cache_dir=/),
      "vp",
      "test",
      "run",
      "a.test.ts",
    ]);
  });

  it("uses $TMPDIR when set, not just /tmp", () => {
    const { real } = linkedTmpdir();
    process.env.TMPDIR = real;
    expect(sandboxArgv("/checkout", "vp", [], { home: "/fake-home" })).toContain(
      `--allow-write=${real}`,
    );
  });

  it("gives the command the temp dir's real path, so tests that compare paths see one spelling", () => {
    const { real, link } = linkedTmpdir();
    const argv = sandboxArgv("/checkout", "vp", [], { home: "/fake-home", tmpdir: link });
    expect(argv).toContain(`--allow-write=${real}`);
    expect(argv.slice(argv.indexOf("--"))).toContain(`TMPDIR=${real}`);
    expect(argv.join("\n")).not.toContain(link);
  });

  it("sets HOME after `--`, so mise itself still sees the real home and its tools", () => {
    const argv = sandboxArgv("/checkout", "vp", [], { home: "/fake-home" });
    const boundary = argv.indexOf("--");
    expect(boundary).toBeGreaterThan(0);
    expect(argv.slice(0, boundary)).not.toContain("HOME=/fake-home");
    expect(argv[boundary + 1]).toBe("env");
    expect(argv).toContain("HOME=/fake-home");
  });

  it("unsets GIT_CONFIG_PARAMETERS, so a harness-injected hooksPath cannot reach git", () => {
    const argv = sandboxArgv("/checkout", "vp", [], { home: "/fake-home" });
    const boundary = argv.indexOf("--");
    expect(argv.slice(boundary + 1, boundary + 3)).toEqual(["env", "-u"]);
    expect(argv).toContain("GIT_CONFIG_PARAMETERS");
  });

  it("keeps PLAYWRIGHT_BROWSERS_PATH on the real browsers, so browser tests do not re-download", () => {
    const argv = sandboxArgv("/checkout", "vp", [], { home: "/fake-home" });
    expect(argv).toContain(`PLAYWRIGHT_BROWSERS_PATH=${playwrightBrowsers}`);
    // Reads only: the browsers dir is not added to the writable set.
    expect(argv).not.toContain(`--allow-write=${playwrightBrowsers}`);
  });

  it("points pnpm at its real cache, and allow-writes only that dir, not ~/Library/Caches", () => {
    const argv = sandboxArgv("/checkout", "vp", [], { home: "/fake-home" });
    expect(argv).toContain(`pnpm_config_cache_dir=${pnpmCache}`);
    expect(argv).toContain(`--allow-write=${pnpmCache}`);
    expect(argv).not.toContain(
      `--allow-write=${NodePath.join(NodeOS.homedir(), "Library", "Caches")}`,
    );
  });

  it("refuses to run without a throwaway home", () => {
    expect(() => sandboxArgv("/checkout", "vp", [])).toThrow(/home/);
    expect(() => sandboxArgv("/checkout", "vp", [], { tmpdir: "/tmp" })).toThrow(/home/);
  });
});

describe("newTempHome", () => {
  it("returns a path under the temp dir's real path", () => {
    const { real, link } = linkedTmpdir();
    expect(NodePath.dirname(newTempHome(link))).toBe(real);
  });

  it("creates a fresh directory under the sandbox's temp dir for the caller to remove", () => {
    const tmpdir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sandbox-test-")),
    );
    const home = newTempHome(tmpdir);
    try {
      expect(NodeFS.statSync(home).isDirectory()).toBe(true);
      expect(home.startsWith(tmpdir)).toBe(true);
      // Distinct per call, so concurrent sandboxed commands do not share a HOME.
      expect(newTempHome(tmpdir)).not.toBe(home);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(tmpdir, { recursive: true, force: true });
    }
  });
});

describe("badTestFiles", () => {
  it("refuses an empty list", () => {
    expect(badTestFiles(checkout, [])).toBe("no test files given");
  });

  it("accepts a file of the checkout", () => {
    expect(badTestFiles(checkout, ["upgrade-sandbox.mjs"])).toBeNull();
  });

  it("accepts an absolute path that exists", () => {
    expect(badTestFiles(checkout, [import.meta.filename])).toBeNull();
  });

  it("refuses a path that does not exist", () => {
    expect(badTestFiles(checkout, ["apps/web/src/nope.test.ts"])).toBe(
      `not an existing file in ${checkout}: apps/web/src/nope.test.ts`,
    );
  });

  it("refuses a directory", () => {
    expect(badTestFiles(checkout, ["."])).toBe(`not an existing file in ${checkout}: .`);
  });

  it("refuses a literal glob that matched nothing", () => {
    const glob = "apps/web/src/*question*.browser.test.tsx";
    expect(badTestFiles(checkout, [glob])).toBe(`not an existing file in ${checkout}: ${glob}`);
  });
});
