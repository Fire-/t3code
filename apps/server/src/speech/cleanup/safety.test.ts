import { expect, it } from "vite-plus/test";

import { type Action, enforce, ProtectedTerms } from "./safety.ts";

const decide = (text: string, labels: ReadonlyArray<Action>) => {
  const words = text.split(" ");
  const actions = [...labels];
  enforce(
    words,
    actions,
    words.map(() => false),
    new ProtectedTerms(),
  );
  return actions;
};

it("keeps an interjection the tagger labels filler when it opens a sentence", () => {
  expect(decide("Ah, that works.", ["filler", "keep", "keep"])).toEqual(["keep", "keep", "keep"]);
  expect(decide("Okay. Ah, I see.", ["keep", "filler", "keep", "keep"])).toEqual([
    "keep",
    "keep",
    "keep",
    "keep",
  ]);
  expect(decide("Oh, wow, nice.", ["filler", "filler", "keep"])).toEqual([
    "keep",
    "filler",
    "keep",
  ]);
});

it("drops an ah inside a sentence, where it is a hesitation", () => {
  expect(decide("I think, ah, it works.", ["keep", "keep", "filler", "keep", "keep"])).toEqual([
    "keep",
    "keep",
    "filler",
    "keep",
    "keep",
  ]);
});

it("still drops hesitation fillers next to an interjection", () => {
  expect(decide("Ah, um, that works.", ["filler", "filler", "keep", "keep"])).toEqual([
    "keep",
    "filler",
    "keep",
    "keep",
  ]);
  expect(decide("Uh, that works.", ["filler", "keep", "keep"])).toEqual(["filler", "keep", "keep"]);
});
