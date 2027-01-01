import "~/index.css";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { V2ItemInspector } from "./V2ItemInspector";

const environmentId = EnvironmentId.make("env");

const commandOutput = (text: string) =>
  Atom.make(
    AsyncResult.success<CommandOutputView, never>({
      output: { ...EMPTY_TERMINAL_OUTPUT, text },
      running: true,
    }),
  );

function projectedItem(
  kind: "command_execution" | "dynamic_tool",
  fields: { readonly output?: string; readonly exitCode?: number } = {},
): OrchestrationV2ProjectedTurnItem {
  const itemId = TurnItemId.make("tool-item");
  const base = {
    id: itemId,
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
  };
  return {
    position: 1,
    visibility: "local",
    sourceThreadId: ThreadId.make("thread"),
    sourceItemId: itemId,
    item:
      kind === "command_execution"
        ? { ...base, type: "command_execution", input: "npm test", ...fields }
        : {
            ...base,
            type: "dynamic_tool",
            toolName: "search",
            input: { query: "tests" },
            ...fields,
          },
  };
}

it("copies a finished shell command with its output", async () => {
  await using screen = await render(
    <V2ItemInspector
      projectedItem={projectedItem("command_execution", { output: "ok", exitCode: 0 })}
      environmentId={environmentId}
    />,
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  expect(write).toHaveBeenCalledWith("npm test\n\nOutput:\nok");
});

it("copies a streaming shell command with the output streamed so far", async () => {
  await using screen = await render(
    <V2ItemInspector
      projectedItem={projectedItem("command_execution")}
      environmentId={environmentId}
      source={{
        detail: () => {
          throw new Error("detail is not fetched while output streams");
        },
        commandOutput: () => commandOutput("streamed line"),
      }}
    />,
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  expect(write).toHaveBeenCalledWith("npm test\n\nOutput:\nstreamed line");
});

it("copies a dynamic tool call with its output", async () => {
  await using screen = await render(
    <V2ItemInspector
      projectedItem={projectedItem("dynamic_tool", { output: "result" })}
      environmentId={environmentId}
    />,
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).first().click();
  expect(write).toHaveBeenCalledWith(expect.stringMatching(/\n\nOutput:\nresult$/u));
});
