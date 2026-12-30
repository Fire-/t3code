import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), approvalsAtom: null as unknown }));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup(
  escalation?: ChildThreadApproval["approval"]["escalation"],
  overrides: Partial<ChildThreadApproval["approval"]> = {},
) {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
        ...(escalation === undefined ? {} : { escalation }),
        ...overrides,
      },
    },
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("shows the delegating thread's recommendation beside the approve button", async () => {
  const thread = setup({
    byThreadId: ThreadId.make("parent"),
    recommendation: "approve",
    why: "It only reflows the source files.",
  });
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  const note = screen.getByRole("note", { name: "Another thread's recommendation" });
  await expect
    .element(note)
    .toHaveTextContent("Another thread: It only reflows the source files. Recommends approving.");
  await expect
    .element(screen.getByRole("button", { name: "Approve", exact: true }))
    .toBeInTheDocument();
});

it("sends a single approval from the provider's main allow button", async () => {
  const thread = setup(undefined, {
    options: [
      { decision: "accept", label: "Yes, allow" },
      { decision: "acceptForSession", label: "Yes, and always allow low impact commands" },
      { decision: "decline", label: "No, cancel" },
    ],
  });
  state.respond.mockReset();
  state.respond.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Yes, allow", exact: true }).click();
  expect(state.respond).toHaveBeenCalledTimes(1);
  expect(state.respond.mock.calls[0]![0].input.decision).toBe("accept");
});

it("names the tool when the approval has no detail, and the kind only as a last resort", async () => {
  const thread = setup(undefined, { detail: "", title: "Script" });
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await expect.element(screen.getByText("Script", { exact: true })).toBeInTheDocument();
  await expect.element(screen.getByText("command", { exact: true })).not.toBeInTheDocument();
});

it("names the parent and puts the recommendation after its reason", async () => {
  const thread = setup({
    byThreadId: ThreadId.make("parent"),
    byTitle: "Cleanup lead",
    recommendation: "deny",
    why: "It deletes the build cache.",
  });
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  const note = screen.getByRole("note", { name: "Cleanup lead's recommendation" });
  await expect
    .element(note)
    .toHaveTextContent("Cleanup lead: It deletes the build cache. Recommends denying.");
});

it("falls back to a neutral name when the escalating thread has no title", async () => {
  const thread = setup({
    byThreadId: ThreadId.make("parent"),
    recommendation: "approve",
    why: "It only reflows the source files.",
  });
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  const note = screen.getByRole("note", { name: "Another thread's recommendation" });
  await expect
    .element(note)
    .toHaveTextContent("Another thread: It only reflows the source files. Recommends approving.");
});
