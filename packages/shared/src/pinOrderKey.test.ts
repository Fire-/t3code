import { describe, expect, it } from "vite-plus/test";

import {
  bottomOfLeadingPinTierOrderKey,
  isLeadingPinTierKey,
  secondInPinnedRunOrderKey,
  topOfPinnedRunOrderKey,
  topOfStandardPinTierOrderKey,
} from "./pinOrderKey.ts";

describe("secondInPinnedRunOrderKey", () => {
  it("returns a fresh key, like the top-of-run key, when nothing is pinned", () => {
    expect(secondInPinnedRunOrderKey([])).toBe(topOfPinnedRunOrderKey([]));
    expect(secondInPinnedRunOrderKey([null, undefined])).toBe(topOfPinnedRunOrderKey([]));
  });

  it("places a new pin below the only existing pin", () => {
    const key = secondInPinnedRunOrderKey(["g"]);
    expect(key).not.toBeNull();
    expect(key! > "g").toBe(true);
  });

  it("places a new pin between the two smallest keys", () => {
    const key = secondInPinnedRunOrderKey(["t", "g", "m"]);
    expect(key).not.toBeNull();
    expect(key! > "g").toBe(true);
    expect(key! < "m").toBe(true);
  });

  it("keeps tiered keys in their tier", () => {
    const key = secondInPinnedRunOrderKey(["0g", "0t"]);
    expect(key).not.toBeNull();
    expect(key! > "0g").toBe(true);
    expect(key! < "0t").toBe(true);
  });

  it("falls back to the top-of-run key when the smallest key is duplicated", () => {
    expect(secondInPinnedRunOrderKey(["g", "t", "g"])).toBe(
      topOfPinnedRunOrderKey(["g", "t", "g"]),
    );
    expect(secondInPinnedRunOrderKey(["g", "g"])).toBe(topOfPinnedRunOrderKey(["g"]));
  });

  it("reads one-shot iterables only once", () => {
    function* keys() {
      yield "g";
      yield "g";
    }
    expect(secondInPinnedRunOrderKey(keys())).toBe(topOfPinnedRunOrderKey(["g"]));
  });

  it("returns null for corrupt keys", () => {
    expect(secondInPinnedRunOrderKey(["g", "m!"])).toBeNull();
    expect(secondInPinnedRunOrderKey(["!!", "g"])).toBeNull();
    expect(secondInPinnedRunOrderKey(["ma"])).toBeNull();
  });
});

describe("isLeadingPinTierKey", () => {
  it("recognizes the leading-tier prefix", () => {
    expect(isLeadingPinTierKey("0g")).toBe(true);
    expect(isLeadingPinTierKey("0")).toBe(true);
    expect(isLeadingPinTierKey("g")).toBe(false);
    expect(isLeadingPinTierKey("")).toBe(false);
    expect(isLeadingPinTierKey(null)).toBe(false);
    expect(isLeadingPinTierKey(undefined)).toBe(false);
  });
});

describe("topOfStandardPinTierOrderKey", () => {
  it("returns a fresh key, like the top-of-run key, when nothing is pinned", () => {
    expect(topOfStandardPinTierOrderKey([])).toBe(topOfPinnedRunOrderKey([]));
    expect(topOfStandardPinTierOrderKey([null, undefined])).toBe(topOfPinnedRunOrderKey([]));
  });

  it("places a new pin below every top-tier pin and above the standard tier", () => {
    const key = topOfStandardPinTierOrderKey(["0t", "g", "m"]);
    expect(key).not.toBeNull();
    expect(key! > "0t").toBe(true);
    expect(key! < "g").toBe(true);
  });

  it("returns a fresh key when only top-tier pins exist", () => {
    const key = topOfStandardPinTierOrderKey(["0g", "0t"]);
    expect(key).not.toBeNull();
    expect(key! > "0t").toBe(true);
  });

  it("skips corrupt top-tier keys without breaking standard placement", () => {
    const key = topOfStandardPinTierOrderKey(["0!", "0ma", "g"]);
    expect(key).not.toBeNull();
    expect(key! < "g").toBe(true);
  });

  it("returns null for a corrupt smallest standard key", () => {
    expect(topOfStandardPinTierOrderKey(["0t", "ma"])).toBeNull();
    expect(topOfStandardPinTierOrderKey(["!!", "g"])).toBeNull();
  });

  it("reads one-shot iterables only once", () => {
    function* keys() {
      yield "0t";
      yield "g";
    }
    expect(topOfStandardPinTierOrderKey(keys())).toBe(topOfStandardPinTierOrderKey(["0t", "g"]));
  });
});

describe("bottomOfLeadingPinTierOrderKey", () => {
  it("returns a fresh top-tier key when no top-tier pins exist", () => {
    expect(bottomOfLeadingPinTierOrderKey([])).toBe(`0${topOfPinnedRunOrderKey([])}`);
    expect(bottomOfLeadingPinTierOrderKey(["g", "m"])).toBe(`0${topOfPinnedRunOrderKey([])}`);
  });

  it("places a promoted pin below the last top-tier pin", () => {
    const key = bottomOfLeadingPinTierOrderKey(["0g", "0t", "m"]);
    expect(key).not.toBeNull();
    expect(key! > "0t").toBe(true);
    expect(key! < "m").toBe(true);
  });

  it("ignores standard, corrupt, and keyless entries", () => {
    expect(bottomOfLeadingPinTierOrderKey(["0ma", "g", null])).toBe(
      `0${topOfPinnedRunOrderKey([])}`,
    );
    const key = bottomOfLeadingPinTierOrderKey(["0t", "g", null]);
    expect(key).not.toBeNull();
    expect(key! > "0t").toBe(true);
  });
});
