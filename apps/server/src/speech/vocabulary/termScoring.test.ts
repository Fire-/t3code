import { describe, expect, it } from "vite-plus/test";

import {
  makeCommonWords,
  makeTermScores,
  messageWords,
  soundKey,
  TERM_HALF_LIFE_MS,
  type TermMessage,
} from "./termScoring.ts";

const isCommon = makeCommonWords([
  "the",
  "we",
  "use",
  "for",
  "dictation",
  "start",
  "trust",
  "sent",
  "at",
  "context",
  "and",
  "is",
  "on",
  "it",
  "gb",
  "with",
  "field",
]);

let sequence = 0;
const message = (text: string, overrides: Partial<TermMessage> = {}): TermMessage => ({
  messageId: `m${(sequence += 1)}`,
  threadId: "thread-a",
  projectId: "project-a",
  weight: 1,
  text,
  at: 0,
  ...overrides,
});

describe("messageWords", () => {
  it("skips code, links, paths and ids, and marks sentence starts", () => {
    expect(
      messageWords(
        "Parakeet beats `inline code` at https://example.com/x and src/speech/a.ts. Qwen too 0123abcd ```\nfenced Deepgram\n```",
      ),
    ).toEqual([
      { word: "Parakeet", initial: true },
      { word: "beats", initial: false },
      { word: "at", initial: false },
      { word: "and", initial: false },
      { word: "Qwen", initial: true },
      { word: "too", initial: false },
    ]);
  });

  it("skips quote markers and their citation block, the user's own quotes included", () => {
    expect(
      messageWords(
        'Compare [assistant-quote-1] with [user-quote-2]\n\n<assistant_citations>\n[{"id": "user-quote-2", "citation": {"text": "Parakeet"}}]\n</assistant_citations>',
      ),
    ).toEqual([
      { word: "Compare", initial: true },
      { word: "with", initial: false },
    ]);
  });
});

describe("makeCommonWords", () => {
  it("treats inflected and prefixed forms of known words as common", () => {
    expect(isCommon("restarted")).toBe(true);
    expect(isCommon("untrusted")).toBe(true);
    expect(isCommon("dictations")).toBe(true);
    expect(isCommon("deepgram")).toBe(false);
  });
});

describe("makeTermScores", () => {
  it("ranks rare words seen in two or more messages, in their usual spelling", () => {
    const terms = makeTermScores(isCommon);
    terms.add(message("We use Deepgram for dictation."));
    terms.add(message("Deepgram and Qwen on it."));
    terms.add(message("Parakeet once."));
    expect(terms.top({ threadId: "thread-a", projectId: "project-a", now: 0, limit: 10 })).toEqual([
      "Deepgram",
    ]);
  });

  it("counts a message once", () => {
    const terms = makeTermScores(isCommon);
    const first = message("Deepgram");
    terms.add(first);
    terms.add(first);
    expect(terms.has(first.messageId)).toBe(true);
    expect(terms.top({ threadId: "thread-a", now: 0, limit: 10 })).toEqual([]);
  });

  it("prefers the current thread's terms over other threads", () => {
    const terms = makeTermScores(isCommon);
    for (let i = 0; i < 5; i += 1)
      terms.add(message("Moondream", { threadId: "thread-b", projectId: "project-b" }));
    terms.add(message("Deepgram"));
    terms.add(message("Deepgram"));
    expect(terms.top({ threadId: "thread-a", projectId: "project-a", now: 0, limit: 2 })).toEqual([
      "Deepgram",
      "Moondream",
    ]);
  });

  it("decays older mentions exactly, in any order", () => {
    const now = 10 * TERM_HALF_LIFE_MS.thread;
    const ordered = makeTermScores(isCommon);
    const reversed = makeTermScores(isCommon);
    const old = [message("Qwen", { at: 0 }), message("Qwen", { at: TERM_HALF_LIFE_MS.thread })];
    const fresh = [message("Deepgram", { at: now }), message("Deepgram", { at: now })];
    for (const entry of [...old, ...fresh]) ordered.add(entry);
    for (const entry of [...fresh, ...old].reverse()) reversed.add(entry);
    const input = { threadId: "thread-a", projectId: "project-a", now, limit: 10 };
    expect(ordered.top(input)).toEqual(["Deepgram", "Qwen"]);
    expect(reversed.top(input)).toEqual(ordered.top(input));
  });

  it("leaves out log field names, common acronyms and stray casing", () => {
    const terms = makeTermScores(isCommon);
    for (let i = 0; i < 4; i += 1)
      terms.add(message("the sentAt field is 4 GB with context and Deepgram"));
    terms.add(message("the conteXt Deepgram"));
    expect(terms.top({ threadId: "thread-a", now: 0, limit: 10 })).toEqual(["Deepgram"]);
  });

  it("keeps only the stronger of two terms that sound alike, and fills the slot", () => {
    const terms = makeTermScores(isCommon);
    for (let i = 0; i < 3; i += 1) terms.add(message("Qwen and Deepgram"));
    for (let i = 0; i < 2; i += 1) terms.add(message("Quinn and Parakeet"));
    expect(terms.top({ threadId: "thread-a", now: 0, limit: 3 })).toEqual([
      "Qwen",
      "Deepgram",
      "Parakeet",
    ]);
  });

  it("does not compare acronyms by sound", () => {
    const terms = makeTermScores(isCommon);
    for (let i = 0; i < 3; i += 1) terms.add(message("the SSH is on"));
    for (let i = 0; i < 2; i += 1) terms.add(message("the Sash is on"));
    expect(terms.top({ threadId: "thread-a", now: 0, limit: 10 })).toEqual(["SSH", "Sash"]);
  });
});

describe("soundKey", () => {
  it("matches spellings of one sound and keeps different words apart", () => {
    expect(soundKey("quinn")).toBe(soundKey("qwen"));
    expect(soundKey("phonics")).toBe(soundKey("fonix"));
    expect(soundKey("parakeet")).not.toBe(soundKey("parquet"));
    expect(soundKey("mise")).toBeUndefined();
    expect(soundKey("gpt-5")).toBeUndefined();
  });
});
