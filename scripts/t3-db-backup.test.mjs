import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const helper = NodePath.join(import.meta.dirname, "t3-db-backup.sh");
const daemonScript = NodePath.join(import.meta.dirname, "daemon.sh");
let runtime = "";
let db = "";
let backups = "";
let writer = null;

const threads = (file) => {
  const copy = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return copy.prepare("SELECT COUNT(*) AS n FROM threads").get().n;
  } finally {
    copy.close();
  }
};
const copies = () =>
  NodeFS.readdirSync(backups)
    .filter((name) => /^statev2-[^.]+\.sqlite$/.test(name))
    .sort();

// `writer` stays open like the running server's connection, so its rows are still in the WAL.
beforeEach(() => {
  runtime = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-db-backup-test-"));
  NodeFS.mkdirSync(NodePath.join(runtime, "userdata"));
  db = NodePath.join(runtime, "userdata/statev2.sqlite");
  backups = NodePath.join(runtime, "userdata/backups");
  writer = new NodeSqlite.DatabaseSync(db);
  writer.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE threads (id); INSERT INTO threads VALUES (1)",
  );
});
afterEach(() => {
  writer.close();
  NodeFS.rmSync(runtime, { recursive: true, force: true });
});

describe("t3-db-backup.sh", () => {
  const backup = () =>
    NodeChildProcess.spawnSync("bash", [helper, db, backups, "2"], { encoding: "utf8" });

  it("copies rows a running server has not checkpointed and keeps the newest copies", () => {
    NodeFS.mkdirSync(backups);
    for (const day of ["01", "02", "03"])
      NodeFS.writeFileSync(NodePath.join(backups, `statev2-2026-01-${day}_000000.sqlite`), "old");
    NodeFS.writeFileSync(NodePath.join(backups, "statev2-2026-01-04_000000.sqlite.partial"), "cut");
    const r = backup();
    expect(r.status, r.stdout).toBe(0);
    expect(NodeFS.readdirSync(backups).sort()).toEqual([
      "statev2-2026-01-03_000000.sqlite",
      expect.stringMatching(/^statev2-\d{4}-\d\d-\d\d_\d{6}\.sqlite$/),
    ]);
    expect(threads(NodePath.join(backups, copies()[1]))).toBe(1);
    expect(r.stdout).toMatch(/statev2-\S+\.sqlite \(\d+ MB\) in \d+s\n$/);
  });

  it("copies to an exact file with --to and leaves the files beside it alone", () => {
    const to = NodePath.join(backups, "statev2-pre-upgrade-2026-01-05.sqlite");
    NodeFS.mkdirSync(backups);
    const others = ["01", "02", "03"].map((day) => `statev2-pre-upgrade-2026-01-${day}.sqlite`);
    for (const name of others) NodeFS.writeFileSync(NodePath.join(backups, name), "old");
    // An earlier copy that someone opened; its -wal must not end up beside the new one.
    NodeFS.writeFileSync(to, "old");
    NodeFS.writeFileSync(`${to}-wal`, "old");
    const r = NodeChildProcess.spawnSync("bash", [helper, "--to", to, db], { encoding: "utf8" });
    expect(r.status, r.stdout).toBe(0);
    expect(NodeFS.readdirSync(backups).sort()).toEqual([...others, NodePath.basename(to)]);
    expect(threads(to)).toBe(1);
  });

  it("finishes while another process keeps writing", async () => {
    writer.exec(`CREATE TABLE filler (x);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000)
      INSERT INTO filler SELECT randomblob(4000) FROM n`);
    const busy = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 5000 });
        // No pauses for fsync or checkpoints, in which a plain .backup could finish.
        db.exec("PRAGMA synchronous = OFF; PRAGMA wal_autocheckpoint = 0");
        const write = () => { db.exec("INSERT INTO threads VALUES (2)"); setImmediate(write); };
        write();
        console.log("writing");`,
        db,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = NodeEvents.once(busy, "exit");
    try {
      await NodeEvents.once(busy.stdout, "data");
      // A plain .backup starts over on every write, so it would run into the timeout.
      const r = NodeChildProcess.spawnSync("bash", [helper, db, backups, "2"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(r.status, r.stdout).toBe(0);
    } finally {
      busy.kill("SIGKILL");
      await exited;
    }
    expect(threads(NodePath.join(backups, copies()[0]))).toBeGreaterThan(1);
  });

  it("fails with a reason and keeps the older copies when the database cannot be read", () => {
    writer.close();
    NodeFS.writeFileSync(db, "not a database, ".repeat(100));
    NodeFS.mkdirSync(backups);
    const kept = ["statev2-2026-01-01_000000.sqlite", "statev2-2026-01-02_000000.sqlite"];
    for (const name of kept) NodeFS.writeFileSync(NodePath.join(backups, name), "old");
    const r = backup();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("file is not a database");
    expect(NodeFS.readdirSync(backups).sort()).toEqual(kept);
    writer = new NodeSqlite.DatabaseSync(":memory:");
  });
});

// Only answers health checks. The real server is what would migrate the database.
const FAKE_SERVER = `
import * as NodeHttp from "node:http";
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
NodeHttp.createServer((_, res) => res.end("ok")).listen(port, "127.0.0.1");
`;

const freePort = () =>
  new Promise((resolve) => {
    const probe = NodeNet.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const installBuild = (tier, mtime) => {
  const dir = NodePath.join(runtime, "dist", tier);
  NodeFS.mkdirSync(dir, { recursive: true });
  const bin = NodePath.join(dir, "bin.mjs");
  // The daemon skips a tier whose files never mention statev2.sqlite.
  NodeFS.writeFileSync(bin, `// statev2.sqlite\n${FAKE_SERVER}`);
  NodeFS.utimesSync(bin, mtime, mtime);
};

const startDaemon = async () => {
  const child = NodeChildProcess.spawn("bash", [daemonScript], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      HOME: runtime,
      T3_RUNTIME_DIR: runtime,
      T3_PORT: String(await freePort()),
      T3_HOST: "127.0.0.1",
      T3_HEALTH_TIMEOUT: "20",
      T3_BIN_CHECK_INTERVAL: "0.2",
    },
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const lines = NodeReadline.createInterface({ input: child.stderr })[Symbol.asyncIterator]();
  return {
    /** Log messages up to and including the first that matches. */
    until: async (pattern) => {
      const seen = [];
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error(`the daemon exited before ${pattern}:\n${seen.join("\n")}`);
        seen.push(value.slice(20));
        if (pattern.test(value)) return seen.join("\n");
      }
    },
    [Symbol.asyncDispose]: async () => {
      child.kill("SIGTERM");
      await exited;
    },
  };
};

describe("daemon.sh", () => {
  beforeEach(() => {
    NodeFS.symlinkSync(process.execPath, NodePath.join(runtime, "node.bin"));
    installBuild("bak", 1_000);
    installBuild("current", 2_000);
  });
  const lastBuild = (mtime) =>
    NodeFS.writeFileSync(NodePath.join(runtime, "daemon.last-build"), `${mtime}\n`);
  // A file where the folder belongs makes every backup fail.
  const breakBackups = () => NodeFS.writeFileSync(backups, "");

  it("backs up once before a cold start of a new build", async () => {
    lastBuild(1_000);
    {
      await using daemon = await startDaemon();
      expect(await daemon.until(/Server healthy/)).toMatch(
        /Database backup: \S+\.sqlite[^]*Started server from tier 'current'/,
      );
    }
    await using daemon = await startDaemon();
    expect(await daemon.until(/Server healthy/)).not.toContain("backup");
    expect(copies()).toHaveLength(1);
  });

  it("starts the previous build when a cold start cannot back up", async () => {
    lastBuild(1_000);
    breakBackups();
    await using daemon = await startDaemon();
    const log = await daemon.until(/tier 'bak' is healthy/);
    expect(log).toContain("Database backup failed: cannot create");
    expect(log).not.toContain("Started server from tier 'current'");
  });

  it("backs up before an idle restart onto a new build", async () => {
    lastBuild(2_000);
    await using daemon = await startDaemon();
    await daemon.until(/Server healthy/);
    installBuild("current", 3_000);
    expect(await daemon.until(/New build healthy/)).toMatch(
      /Database backup: \S+\.sqlite[^]*Stopping server[^]*Started server from tier 'current'/,
    );
    expect(copies()).toHaveLength(1);
  });

  it("keeps the running build when an idle restart cannot back up", async () => {
    lastBuild(2_000);
    breakBackups();
    await using daemon = await startDaemon();
    await daemon.until(/Server healthy/);
    installBuild("current", 3_000);
    const log = await daemon.until(/Staying on the running build/);
    expect(log).toContain("Database backup failed: cannot create");
    expect(log).not.toContain("Stopping server");
  });
});
