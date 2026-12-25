import { searchIncomingShareDestinations } from "@t3tools/client-runtime/incoming-share";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ShareDestinationPicker, shareDestinationKey } from "./ShareDestinationPicker";

const at = (day: number) =>
  DateTime.makeUnsafe(`2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`);

function thread(
  name: string,
  title: string,
  day: number,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): EnvironmentThreadShell {
  const id = ThreadId.make(name);
  const provider = ProviderInstanceId.make("codex");
  return scopeThreadShell(EnvironmentId.make("laptop"), {
    id,
    projectId: ProjectId.make("project"),
    title,
    providerInstanceId: provider,
    modelSelection: { instanceId: provider, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: at(day),
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: at(day),
    updatedAt: at(day),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  });
}
const threads = [
  thread("working", "Working thread", 5),
  thread("snoozed", "Snoozed thread", 4, { snoozedAt: at(4), snoozedUntil: at(28) }),
  thread("settled", "Settled thread", 3, { settledOverride: "settled", settledAt: at(3) }),
];

function Picker() {
  const [value, setValue] = useState<string | null>(null);
  return (
    <ShareDestinationPicker
      query=""
      onQueryChange={() => {}}
      destinations={searchIncomingShareDestinations<EnvironmentThreadShell, EnvironmentProject>({
        threads,
        projects: [],
        projectTitle: () => null,
        query: "",
        now: DateTime.toEpochMillis(at(10)),
        picked: threads.find((candidate) => shareDestinationKey("thread", candidate) === value),
      })}
      connected
      scratchAvailable={false}
      projectOf={() => undefined}
      machineLabel={() => null}
      value={value}
      onValueChange={setValue}
    />
  );
}

describe("ShareDestinationPicker shelves", () => {
  it("starts closed, keeps a pick made inside one, and stays keyboard selectable", async () => {
    await using screen = await render(<Picker />);
    const working = screen.getByRole("radio", { name: /Working thread/ });
    const snoozedShelf = screen.getByRole("button", { name: /Snoozed\s*1/ });
    const settledShelf = screen.getByRole("button", { name: /Settled\s*1/ });
    const settled = screen.getByRole("radio", { name: /Settled thread/ });

    await expect.element(snoozedShelf).toHaveAttribute("aria-expanded", "false");
    await expect.element(settledShelf).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Snoozed thread")).not.toBeInTheDocument();
    await expect.element(settled).not.toBeInTheDocument();

    await userEvent.click(settledShelf);
    await expect.element(settledShelf).toHaveAttribute("aria-expanded", "true");
    // An arrow on a header must not pick a thread: the pick is where Send goes.
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(settledShelf).toHaveFocus();
    await expect.element(settled).not.toBeChecked();
    await expect.element(working).not.toBeChecked();
    // Arrow keys step from the recent rows into an open shelf, past the headers.
    await userEvent.click(working);
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(settled).toBeChecked();
    await expect.element(settled).toHaveFocus();

    // Collapsing keeps the picked row in sight, as the sidebar keeps the open thread.
    await userEvent.click(settledShelf);
    await expect.element(settledShelf).toHaveAttribute("aria-expanded", "false");
    await expect.element(settled).toBeVisible();
    await expect.element(settled).toBeChecked();

    await userEvent.click(working);
    await expect.element(settled).not.toBeInTheDocument();

    await userEvent.click(settledShelf);
    await userEvent.click(working);
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(settled).toBeChecked();
  });
});
