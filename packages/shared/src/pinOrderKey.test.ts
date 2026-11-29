import { describe, expect, it } from "vite-plus/test";

import { secondInPinnedRunOrderKey, topOfPinnedRunOrderKey } from "./pinOrderKey.ts";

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
