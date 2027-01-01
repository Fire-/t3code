import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DictationUsage } from "@t3tools/contracts/dictation";
import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { UsageDictationView } from "./UsageDictationSection";

const usageWindow: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-12-19"),
  untilDay: UsageDay.make("2026-12-21"),
  timeZone: "America/Los_Angeles",
};
const environment = (id: string, label: string) => ({
  environmentId: EnvironmentId.make(id),
  label,
});
const bucket = (day: string, model: string, cleanupModel: string | null, dictations: number) => ({
  day: UsageDay.make(day),
  model,
  cleanupModel,
  dictations,
  audioMs: dictations * 60_000,
  words: dictations * 100,
});

it("totals the window, splits it by model and reads out the tapped day", async () => {
  const reports = [
    {
      environmentId: EnvironmentId.make("mac"),
      failed: false,
      usage: {
        buckets: [
          bucket("2026-12-19", "handy-computer/parakeet-unified-en-0.6b-gguf", "claude/haiku", 2),
          bucket("2026-12-21", "handy-computer/Qwen3-ASR-1.7B-gguf", null, 3),
        ],
      } satisfies DictationUsage,
    },
    {
      environmentId: EnvironmentId.make("old"),
      failed: false,
      usage: { buckets: [], unsupported: true as const },
    },
  ];
  await using screen = await render(
    <UsageDictationView
      window={usageWindow}
      environments={[environment("mac", "Mac"), environment("old", "Old box")]}
      reports={reports}
      hour12
    />,
  );

  await expect.element(screen.getByText("Update Old box to include its dictations.")).toBeVisible();
  const transcription = screen.getByRole("list", { name: "By transcription model" });
  await expect.element(transcription).toMatchTextContent(/parakeet-unified-en-0\.6b\s+2\s+min/);
  await expect.element(transcription).toMatchTextContent(/Qwen3-ASR-1\.7B\s+3\s+min/);
  await expect
    .element(screen.getByRole("list", { name: "By cleanup model" }))
    .toMatchTextContent(/No cleanup\s+3\s+min/);

  // The latest day with dictations is read out until another is tapped.
  const readout = screen.getByText(/· 3 dictations · 3\s+min · 300 words$/).first();
  await expect.element(readout).toBeVisible();
  const plot = screen.getByTestId("dictation-plot");
  await userEvent.click(plot, { position: { x: 4, y: 100 } });
  await expect
    .element(screen.getByText(/· 2 dictations · 2\s+min · 200 words$/).first())
    .toBeVisible();

  await screen.getByRole("button", { name: "Words" }).click();
  await expect.element(transcription).toMatchTextContent("Qwen3-ASR-1.7B 300");
});
