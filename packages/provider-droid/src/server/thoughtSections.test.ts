import { assert, describe, it } from "@effect/vitest";

import { splitThoughtSections, thoughtSectionBounds } from "./thoughtSections.ts";

describe("thoughtSections", () => {
  it("splits a finished block at whole-line bold headers, header line included in each section", () => {
    assert.deepStrictEqual(splitThoughtSections("**A**\n\none\n\n**B**\n\ntwo"), [
      "**A**\n\none\n\n",
      "**B**\n\ntwo",
    ]);
  });

  it("keeps a preamble before the first header as section 0", () => {
    assert.deepStrictEqual(splitThoughtSections("Hunch.\n\n**A**\n\none"), [
      "Hunch.\n\n",
      "**A**\n\none",
    ]);
  });

  it("does not split on inline bold or a bold line without a preceding blank line", () => {
    const text =
      "The **file**: events.ts.\n**Label**: still one section.\n**Not a header**\nEnd **phrase**.";
    assert.deepStrictEqual(splitThoughtSections(text), [text]);
  });

  it("holds a trailing line that could still become a header back from the committed text", () => {
    assert.deepStrictEqual(thoughtSectionBounds("Working.\n\n**Chec", false), {
      starts: [0],
      committedEnd: 10,
    });
    assert.deepStrictEqual(thoughtSectionBounds("Working.\n\n**Label**: inline", false), {
      starts: [0],
      committedEnd: "Working.\n\n**Label**: inline".length,
    });
  });

  it("does not open a section at a closed bold line whose newline has not streamed yet", () => {
    assert.deepStrictEqual(thoughtSectionBounds("Working.\n\n**Label**", false), {
      starts: [0],
      committedEnd: 10,
    });
  });

  it("starts the new section once the header line completes", () => {
    assert.deepStrictEqual(thoughtSectionBounds("Working.\n\n**Checking**\n", false), {
      starts: [0, 10],
      committedEnd: 23,
    });
  });

  it("treats the trailing line of a finished block as complete", () => {
    assert.deepStrictEqual(splitThoughtSections("Body.\n\n**Last**"), ["Body.\n\n", "**Last**"]);
  });
});
