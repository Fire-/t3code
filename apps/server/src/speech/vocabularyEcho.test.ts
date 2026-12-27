import { expect, it } from "vite-plus/test";
import { detectVocabularyEcho } from "./vocabularyEcho.ts";

const vocabulary = [
  "Zorblax",
  "Quintrel",
  "Vexmoor",
  "Plindle Kit",
  "trosk-9",
  "Murnell",
  "Gaffeny",
  "Oblique Lark",
  "Sprindt",
  "Kelvane",
  "Huxtamp",
  "Dworl",
];

it("detects the vocabulary appended in list order after the speech", () => {
  const streamed = "please ship the Zorblax build today";
  const finalPass = `Please ship the Zorblax build ${vocabulary.join(" ")}`;
  expect(detectVocabularyEcho(streamed, finalPass, vocabulary)).toEqual({
    runLength: 12,
    vocabularySize: 12,
    streamedWords: 6,
    finalPassWords: 19,
  });
  const partial = `Please ship the build. Quintrel, Plindle Kit, trosk-9, Gaffeny, Sprindt, Dworl.`;
  expect(detectVocabularyEcho("please ship the build", partial, vocabulary)?.runLength).toBe(6);
});

it("keeps dictation that uses vocabulary terms", () => {
  expect(
    detectVocabularyEcho(
      "ask quintrel to rebase vex more onto the plindle kit branch",
      "Ask Quintrel to rebase Vexmoor onto the Plindle Kit branch.",
      vocabulary,
    ),
  ).toBeUndefined();
  const spokenList = "Zorblax, Quintrel, Vexmoor, Plindle Kit, trosk-9, and Murnell are done.";
  expect(
    detectVocabularyEcho(
      "zorblax quintrel vex more plindle kit trosk nine and murnell are done",
      spokenList,
      vocabulary,
    ),
  ).toBeUndefined();
  const outOfOrder = "Dworl Huxtamp Kelvane Sprindt Oblique Lark Gaffeny Murnell";
  expect(detectVocabularyEcho("hi", outOfOrder, vocabulary)).toBeUndefined();
});
