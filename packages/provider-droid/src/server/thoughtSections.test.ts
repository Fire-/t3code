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

  it("splits at a header glued to the end of the previous section's last sentence", () => {
    assert.deepStrictEqual(splitThoughtSections("**A**\n\nDone.**B**\n\nTwo!**C**\n\nThree"), [
      "**A**\n\nDone.",
      "**B**\n\nTwo!",
      "**C**\n\nThree",
    ]);
  });

  it("does not split at glued bold that does not end its line or follow a sentence end", () => {
    const text = "Done.**Note** that this stays.\n\nword**bold**\n\nEnd.";
    assert.deepStrictEqual(splitThoughtSections(text), [text]);
  });

  it("holds a glued header back from the committed text until its line completes", () => {
    for (const partial of [
      "Done.*",
      "Done.**",
      "Done.**Chec",
      "Done.**Checking*",
      "Done.**Checking**",
    ]) {
      assert.deepStrictEqual(
        thoughtSectionBounds(partial, false),
        { starts: [0], committedEnd: 5 },
        partial,
      );
    }
    assert.deepStrictEqual(thoughtSectionBounds("Done.**Checking**\n", false), {
      starts: [0, 5],
      committedEnd: 18,
    });
    assert.deepStrictEqual(thoughtSectionBounds("Done.**Note** that", false), {
      starts: [0],
      committedEnd: 18,
    });
  });

  it("holds a header line back while only one of its closing asterisks has streamed", () => {
    assert.deepStrictEqual(thoughtSectionBounds("Working.\n\n**Label*", false), {
      starts: [0],
      committedEnd: 10,
    });
  });
});
