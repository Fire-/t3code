import { describe, expect, it } from "vite-plus/test";

import { showsMessage, threadUrl } from "./upgrade-ui.mjs";

const HEIGHT = 960;
const ids = ["user-1", "assistant-1"];
const reply = { id: "assistant-1", text: "Done.", top: -8000, bottom: 700 };

describe("threadUrl", () => {
  it("keeps a thread id that contains %3A intact after the router decodes it once", () => {
    const id = "import:droid%3Aabc";
    const url = threadUrl("http://127.0.0.1:3790", "env-1", id);
    expect(decodeURIComponent(url.split("/").at(-1))).toBe(id);
  });
});

describe("showsMessage", () => {
  it("passes on the last reply alone, when the user's message is scrolled out of the page", () => {
    expect(showsMessage([reply], ids, HEIGHT)).toBe(true);
  });

  it.each([
    ["no rows", []],
    ["a message from another thread", [{ ...reply, id: "assistant-9" }]],
    ["an empty row", [{ ...reply, text: " \n" }]],
    ["a row above the viewport", [{ ...reply, top: -900, bottom: 0 }]],
    ["a row below the viewport", [{ ...reply, top: HEIGHT, bottom: 1200 }]],
  ])("fails on %s", (_, rows) => {
    expect(showsMessage(rows, ids, HEIGHT)).toBe(false);
  });
});
