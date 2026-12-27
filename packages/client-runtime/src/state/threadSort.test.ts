import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  activeSortKeys,
  activeThreadSortKey,
  generateSpreadPinOrderKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
  resolveSettledThreadTimestamp,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
  sortThreads,
  type SettledThreadTimestampInput,
  type ThreadSortInput,
} from "./threadSort.ts";

type TestThread = { readonly id: string } & ThreadSortInput;

function makeThread(overrides: Partial<TestThread> = {}): TestThread {
  return {
    id: "thread-1",
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    messages: [],
    latestUserMessageAt: null,
    ...overrides,
  };
}

describe("resolveSettledThreadTimestamp", () => {
  it("prefers the persisted settlement stamp over later activity", () => {
    expect(
      resolveSettledThreadTimestamp({
        settledAt: "2026-03-09T10:00:00.000Z",
        latestUserMessageAt: "2026-03-09T11:00:00.000Z",
        latestRun: null,
        updatedAt: "2026-03-09T12:00:00.000Z",
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });
});

describe("sortSettledThreads", () => {
  const settled = (input: {
    id: string;
    settledAt?: string | null;
    latestUserMessageAt?: string | null;
    latestRun?: SettledThreadTimestampInput["latestRun"];
    updatedAt?: string;
  }) => ({
    id: input.id,
    settledAt: input.settledAt ?? null,
    latestUserMessageAt: input.latestUserMessageAt ?? null,
    latestRun: input.latestRun ?? null,
    updatedAt: input.updatedAt ?? "2026-03-09T09:00:00.000Z",
  });

  it("counts a turn completion as activity for auto-settled threads", () => {
    const sorted = sortSettledThreads([
      settled({ id: "message-only", latestUserMessageAt: "2026-03-09T10:04:00.000Z" }),
      settled({
        id: "completed-later",
        latestUserMessageAt: "2026-03-09T10:00:00.000Z",
        latestRun: {
          runId: RunId.make("run-1"),
          status: "completed",
          assistantMessageId: null,
          requestedAt: "2026-03-09T10:00:00.000Z",
          startedAt: "2026-03-09T10:00:00.000Z",
          completedAt: "2026-03-09T10:30:00.000Z",
        },
      }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["completed-later", "message-only"]);
  });
});

describe("sortThreads", () => {
  it.each(["updated_at"] as const)(
    "preserves references, input order and descending id ties for %s",
    (sortOrder) => {
      const threads = Object.freeze([
        makeThread({ id: "a" }),
        makeThread({ id: "z" }),
        makeThread({ id: "invalid-a", createdAt: "invalid", updatedAt: "invalid" }),
        makeThread({ id: "invalid-z", createdAt: "invalid", updatedAt: "invalid" }),
      ]);
      const sorted = sortThreads(threads, sortOrder);
      expect(sorted).toEqual([threads[1], threads[0], threads[3], threads[2]]);
      expect(sorted[0]).toBe(threads[1]);
      expect(threads[0]?.id).toBe("a");
    },
  );

  it("orders last user message by what the user wrote, not agent messages in the user role", () => {
    const sorted = sortThreads(
      [
        makeThread({
          id: "agent-posted",
          latestUserAuthoredMessageAt: "2026-03-09T10:00:00.000Z",
          latestUserMessageAt: "2026-03-09T10:30:00.000Z",
        }),
        makeThread({
          id: "user-wrote",
          latestUserAuthoredMessageAt: "2026-03-09T10:10:00.000Z",
          latestUserMessageAt: "2026-03-09T10:10:00.000Z",
        }),
      ],
      "updated_at",
    );

    expect(sorted.map((thread) => thread.id)).toEqual(["user-wrote", "agent-posted"]);
  });
});

describe("planPinnedReorder across the pin tiers", () => {
  const tieredKeysById = (keys: Record<string, string | null>) =>
    new Map<string, string | null>(Object.entries(keys));

  it("keeps a standard-tier row standard when it drops at the tier boundary", () => {
    const assignments = planPinnedReorder({
      orderedIds: ["home", "moved", "waiting"],
      keysById: tieredKeysById({ home: "0t", waiting: "g", moved: "t" }),
      movedId: "moved",
      preserveLeadingTier: true,
    });
    expect(assignments).toEqual([{ id: "moved", orderKey: pinOrderKeyBetween(null, "g") }]);
  });

  it("keeps a top-tier row top-tier when it drops at the tier boundary", () => {
    const assignments = planPinnedReorder({
      orderedIds: ["home-kept", "home-moved", "waiting"],
      keysById: tieredKeysById({ "home-kept": "0g", "home-moved": "0b", waiting: "m" }),
      movedId: "home-moved",
      preserveLeadingTier: true,
    });
    expect(assignments).toEqual([{ id: "home-moved", orderKey: pinOrderKeyBetween("0g", null) }]);
  });

  it("promotes a row dropped strictly above a top-tier row", () => {
    const assignments = planPinnedReorder({
      orderedIds: ["moved", "home"],
      keysById: tieredKeysById({ home: "0b", moved: "t" }),
      movedId: "moved",
      preserveLeadingTier: true,
    });
    const key = assignments[0]!.orderKey;
    expect(key).not.toBeNull();
    expect(key > "0b").toBe(false);
  });

  it("demotes a top-tier row dropped strictly below a standard row", () => {
    const assignments = planPinnedReorder({
      orderedIds: ["waiting", "moved"],
      keysById: tieredKeysById({ waiting: "g", moved: "0b" }),
      movedId: "moved",
      preserveLeadingTier: true,
    });
    const key = assignments[0]!.orderKey;
    expect(key).not.toBeNull();
    expect(key > "g").toBe(true);
  });

  it("keeps top-tier keys when the fallback rewrites the section", () => {
    const keysById = new Map<string, string | null>([
      ["home", "0b"],
      ["waiting-1", null],
      ["waiting-2", null],
    ]);
    const assignments = planPinnedReorder({
      orderedIds: ["waiting-1", "waiting-2", "home"],
      keysById,
      movedId: "home",
      preserveLeadingTier: true,
    });
    const keys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
    expect(keys.get("home")).toMatch(/^0[a-z]+$/);
    const updated = [
      { id: "home", pinOrderKey: keys.get("home") },
      { id: "waiting-1", pinOrderKey: keys.get("waiting-1") },
      { id: "waiting-2", pinOrderKey: keys.get("waiting-2") },
    ];
    expect(sortPinnedThreadsByOrderKey(updated as never).map((thread) => thread.id)).toEqual([
      "home",
      "waiting-1",
      "waiting-2",
    ]);
  });

  it("materializes keyless standard rows below top-tier rows on a rewrite", () => {
    const keysById = new Map<string, string | null>([
      ["home", "0b"],
      ["waiting-1", null],
      ["waiting-2", null],
    ]);
    const assignments = planPinnedReorder({
      orderedIds: ["home", "waiting-1", "waiting-2"],
      keysById,
      movedId: "home",
      preserveLeadingTier: true,
    });
    const keys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
    expect(keys.get("waiting-1")! > keys.get("home")!).toBe(true);
    expect(keys.get("waiting-2")! > keys.get("waiting-1")!).toBe(true);
  });

  it("leaves the untiered behavior in place for the Active section", () => {
    const keysById = new Map<string, string | null>([
      ["home", "0t"],
      ["waiting", "g"],
      ["moved", "t"],
    ]);
    const assignments = planPinnedReorder({
      orderedIds: ["home", "moved", "waiting"],
      keysById,
      movedId: "moved",
    });
    expect(assignments).toEqual([{ id: "moved", orderKey: pinOrderKeyBetween("0t", "g") }]);
  });
});

describe("planPinnedReorder with hidden rows", () => {
  it("materializes keyless rows without overwriting hidden slots", () => {
    const reserved = generateSpreadPinOrderKeys(6);
    const keysById = new Map<string, string | null>([
      ["a", null],
      ["b", null],
      ["c", null],
      ...reserved.map((key, i) => [`hidden-${i}`, key] as const),
    ]);
    const assignments = planPinnedReorder({ orderedIds: ["c", "a", "b"], keysById, movedId: "c" });
    expect(assignments.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    const keys = assignments.map(({ orderKey }) => orderKey);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => !reserved.includes(key))).toBe(true);
  });
});

describe("generateSpreadPinOrderKeys", () => {
  it.each([1, 676])("leaves unique, insertable keys for %i threads", (count) => {
    const keys = generateSpreadPinOrderKeys(count);
    expect(keys).toHaveLength(count);
    expect(new Set(keys).size).toBe(count);
    expect([...keys].sort()).toEqual(keys);
    for (let index = 0; index < keys.length; index += 1) {
      const before = keys[index - 1] ?? null;
      const after = keys[index]!;
      expect(after).toMatch(/^[a-z]*[b-z]$/);
      const between = pinOrderKeyBetween(before, after);
      expect(between).not.toBeNull();
      expect(between! < after).toBe(true);
      if (before !== null) expect(between! > before).toBe(true);
    }
  });
});

describe("sortActiveThreadsByOrderKey", () => {
  it("keeps new and reopened threads ahead of the saved order", () => {
    const sorted = sortActiveThreadsByOrderKey([
      {
        id: "arranged-first",
        createdAt: "2026-03-09T09:00:00.000Z",
        activeOrderKey: "f",
      },
      {
        id: "new",
        createdAt: "2026-03-09T11:00:00.000Z",
        activeOrderKey: null,
      },
      {
        id: "arranged-last",
        createdAt: "2026-03-09T12:00:00.000Z",
        unsettledAt: "2026-03-09T13:00:00.000Z",
        activeOrderKey: "t",
      },
      {
        id: "reopened",
        createdAt: "2026-03-01T09:00:00.000Z",
        unsettledAt: "2026-03-09T12:00:00.000Z",
      },
    ]);
    expect(sorted.map((thread) => thread.id)).toEqual([
      "reopened",
      "new",
      "arranged-first",
      "arranged-last",
    ]);
  });

  it("places an arranged thread between unarranged ones without arranging them", () => {
    const newer = { id: "newer", createdAt: "2026-03-09T12:00:00.000Z" };
    const older = { id: "older", createdAt: "2026-03-09T10:00:00.000Z", unsettledAt: null };
    const arranged = {
      id: "arranged",
      createdAt: "2026-03-01T09:00:00.000Z",
      activeOrderKey: pinOrderKeyBetween(activeThreadSortKey(newer), activeThreadSortKey(older)),
    };
    const brandNew = { id: "brand-new", createdAt: "2026-03-10T09:00:00.000Z" };
    const saved = { id: "saved", createdAt: "2026-03-11T09:00:00.000Z", activeOrderKey: "b" };
    expect(
      sortActiveThreadsByOrderKey([saved, older, arranged, newer, brandNew]).map(
        (thread) => thread.id,
      ),
    ).toEqual(["brand-new", "newer", "arranged", "older", "saved"]);
  });

  it("keeps moves inside a group when the group's first member settles", () => {
    const group = { id: "g", name: "G" };
    const at = (day: number) => `2026-06-0${day}T09:00:00.000Z`;
    const a = { id: "a", createdAt: at(1), group };
    const b = { id: "b", createdAt: at(2), group };
    const c = { id: "c", createdAt: at(3), group };
    const d = { id: "d", createdAt: at(4), group };
    const listed = activeSortKeys([a, b, c, d]);
    const movedB = {
      ...b,
      activeOrderKey: pinOrderKeyBetween(null, listed.get(a)!)!,
      activeOrderAt: at(8),
    };
    const movedD = {
      ...d,
      activeOrderKey: pinOrderKeyBetween(movedB.activeOrderKey, listed.get(a)!)!,
      activeOrderAt: at(8),
    };
    expect(sortActiveThreadsByOrderKey([a, movedB, c, movedD]).map((thread) => thread.id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);

    const settledA = { ...a, settledOverride: "settled" as const };
    expect(
      sortActiveThreadsByOrderKey([movedB, c, movedD], undefined, [
        settledA,
        movedB,
        c,
        movedD,
      ]).map((thread) => thread.id),
    ).toEqual(["b", "d", "c"]);
  });
});
