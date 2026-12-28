import { UsageDay } from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import { dictationModelLabel, summarizeDictationUsage } from "./dictationUsage.ts";

const bucket = (day: string, model: string, cleanupModel: string | null, words: number) => ({
  day: UsageDay.make(day),
  model,
  cleanupModel,
  dictations: 1,
  audioMs: words * 500,
  words,
});

describe("summarizeDictationUsage", () => {
  it("sums environments by period, transcription model and cleanup model", () => {
    const summary = summarizeDictationUsage([
      { buckets: [bucket("2026-12-20", "parakeet", "claude/haiku", 10)] },
      {
        buckets: [
          bucket("2026-12-20", "qwen", null, 30),
          bucket("2026-12-21", "parakeet", null, 5),
        ],
      },
    ]);
    expect(summary.totals).toEqual({ dictations: 3, audioMs: 22_500, words: 45 });
    expect(summary.periods.get("2026-12-20")).toEqual({
      dictations: 2,
      audioMs: 20_000,
      words: 40,
    });
    expect(summary.models.map(({ model, words }) => [model, words])).toEqual([
      ["qwen", 30],
      ["parakeet", 15],
    ]);
    expect(summary.cleanupModels.map(({ model, words }) => [model, words])).toEqual([
      [null, 35],
      ["claude/haiku", 10],
    ]);
  });

  it("shortens local model ids only", () => {
    expect(dictationModelLabel("handy-computer/parakeet-unified-en-0.6b-gguf")).toBe(
      "parakeet-unified-en-0.6b",
    );
    expect(dictationModelLabel("openai/gpt-transcribe")).toBe("openai/gpt-transcribe");
  });
});
