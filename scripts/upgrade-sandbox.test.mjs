import { afterEach, describe, expect, it } from "vite-plus/test";

import { badTestFiles, sandboxArgv } from "./upgrade-sandbox.mjs";

// This file sits in scripts/, so it doubles as the existing file the guards pass.
const checkout = import.meta.dirname;
const realTmpdir = process.env.TMPDIR;

afterEach(() => {
  if (realTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmpdir;
});

describe("sandboxArgv", () => {
  it("wraps the command in mise's write sandbox over the checkout and the temp dir", () => {
    expect(sandboxArgv("/checkout", "vp", ["test", "run", "a.test.ts"])).toEqual([
      "mise",
      "x",
      "--deny-write",
      "--allow-write=/checkout",
      `--allow-write=${process.env.TMPDIR ?? "/tmp"}`,
      "--",
      "vp",
      "test",
      "run",
      "a.test.ts",
    ]);
  });

  it("starts with the mise binary, so logged() spawns `mise x --deny-write ...`", () => {
    // The same destructure loggedSandboxed does before handing this to logged().
    const [bin, ...rest] = sandboxArgv("/checkout", "vp", ["test", "run", "a.test.ts"]);
    expect(bin).toBe("mise");
    expect(rest).toEqual([
      "x",
      "--deny-write",
      "--allow-write=/checkout",
      expect.stringMatching(/^--allow-write=/),
      "--",
      "vp",
      "test",
      "run",
      "a.test.ts",
    ]);
  });

  it("uses $TMPDIR when set, not just /tmp", () => {
    process.env.TMPDIR = "/var/folders/xk/T/";
    expect(sandboxArgv("/checkout", "vp", [])).toContain("--allow-write=/var/folders/xk/T/");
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
