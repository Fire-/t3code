import type { TaskCitation } from "@t3tools/shared/assistantCitations";
import type { ReactNode } from "react";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { TaskCitationChip } from "./TaskCitationChip";

const taskCitation: TaskCitation = {
  version: 1,
  stepId: "acp-step-2",
  index: 2,
  total: 4,
  text: "Waiting on fire: confirm the tab renders",
  status: "pending",
  comment: "Already did",
};

const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]');

/** The composer surface stands in for the composer; the chip sits inside a collapsed (hidden) slot. */
function composerSurface(chip: ReactNode) {
  return (
    <div
      data-chat-composer-main-surface="true"
      style={{ position: "fixed", left: 16, right: 16, bottom: 8, height: 96 }}
    >
      {/* A collapsed mobile composer renders no chip, so its pencil trigger has no box. */}
      <div style={{ display: "none" }}>{chip}</div>
    </div>
  );
}

it("docks the comment editor on the composer surface when the trigger has no box", async () => {
  await using _screen = await render(
    composerSurface(
      <TaskCitationChip
        taskCitation={taskCitation}
        commentEditor={{ open: true, onSave: () => true, onOpenChange: () => {} }}
      />,
    ),
  );
  const surface = document.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]')!;
  await expect.element(popup()!).toBeVisible();
  const rect = popup()!.getBoundingClientRect();
  const composer = surface.getBoundingClientRect();
  // Above the composer, not pinned to the viewport corner at (0, 4).
  expect(rect.bottom).toBeLessThanOrEqual(composer.top + 1);
  expect(rect.top).toBeGreaterThan(composer.top - 200);
});
