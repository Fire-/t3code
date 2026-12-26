// How a run's state.json and the request inbox are written when commands overlap. A long
// command (sync, check, rebuild) loads the state, works for minutes, then saves, so a save
// must add its own changes to what is on disk by then instead of putting its old copy back.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

const LOCK_WAIT_MS = 30_000;

// Runs `fn` while no other command holds the lock. The lock is a SQLite transaction because
// the OS drops it when its process dies, so there is never a stale one to clean up. Never run
// a command inside `fn`: every other upgrade command waits for it.
export const withLock = (dir, fn) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "lock.sqlite"), {
    timeout: LOCK_WAIT_MS,
  });
  try {
    db.exec("BEGIN IMMEDIATE");
    return fn();
  } finally {
    db.close();
  }
};

// Each state object as it was last read or saved, which is what its changes are measured from.
const loaded = new WeakMap();

export const readState = (file) => {
  if (!NodeFS.existsSync(file)) return null;
  const state = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  loaded.set(state, structuredClone(state));
  return state;
};

// Readers take no lock, so a file is always replaced whole.
export const writeJson = (file, value) => {
  NodeFS.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  NodeFS.renameSync(`${file}.tmp`, file);
};

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const mergeById = (base = [], mine, disk = []) => {
  const find = (list, id) => list.find((r) => r.id === id);
  return [
    ...disk.map((r) => merge(find(base, r.id), find(mine, r.id) ?? find(base, r.id), r)),
    ...mine.filter((r) => !find(base, r.id) && !find(disk, r.id)),
  ];
};

// What `mine` changed since `base`, applied to `disk`. On the same single value, `mine` wins.
const merge = (base, mine, disk, key) => {
  if (NodeUtil.isDeepStrictEqual(base, mine)) return disk;
  if (key === "notes" || key === "fixes")
    return [...(disk ?? []), ...(mine ?? []).slice(base?.length ?? 0)];
  if (key === "requests") return mergeById(base, mine, disk);
  if (!isRecord(mine)) return mine;
  // Another command removed it, as retire does with an overlay.
  if (base !== undefined && disk === undefined) return undefined;
  const merged = { ...disk };
  for (const k of new Set([...Object.keys(base ?? {}), ...Object.keys(mine)])) {
    const value = merge(base?.[k], mine[k], disk?.[k], k);
    if (value === undefined) delete merged[k];
    else merged[k] = value;
  }
  return merged;
};

// Updates in place: a command keeps references into its state across several saves.
const assignInto = (target, source) => {
  for (const k of Object.keys(target)) if (!(k in source)) delete target[k];
  for (const [k, v] of Object.entries(source)) {
    if (isRecord(target[k]) && isRecord(v)) assignInto(target[k], v);
    else target[k] = v;
  }
};

export const saveState = (dir, file, state, render) =>
  withLock(dir, () => {
    const base = loaded.get(state);
    // Through JSON, so a detail set to undefined counts as absent, as it is on disk.
    const mine = JSON.parse(JSON.stringify(state));
    const disk = NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : base;
    const merged = merge(base ?? {}, mine, disk ?? {});
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    writeJson(file, merged);
    NodeFS.writeFileSync(NodePath.join(NodePath.dirname(file), "report.md"), render(merged));
    loaded.set(state, structuredClone(merged));
    assignInto(state, merged);
  });
