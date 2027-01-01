import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { rememberSentMessage, type FailedSendRestoreDecision } from "./failedSendRestore.logic";
import { useFailedSendRestore } from "./useFailedSendRestore";

const threadRef = {
  environmentId: EnvironmentId.make("failed-send-environment"),
  threadId: ThreadId.make("failed-send-thread"),
};

const failedRun = (id: string) => ({
  runs: [
    {
      id: RunId.make(`${id}-run`),
      ordinal: 1,
      userMessageId: MessageId.make(`${id}-message`),
      status: "failed",
      startedAt: null,
    },
  ],
  turnItems: [
    {
      runId: RunId.make(`${id}-run`),
      type: "error",
      failure: { class: "provider_error", message: `${id} rejected` },
    },
  ],
  messages: [{ id: MessageId.make(`${id}-message`), attachments: [], createdBy: "user" }],
});

function Harness(props: {
  readonly projection: object;
  readonly ready: boolean;
  readonly restore: (decision: FailedSendRestoreDecision) => Promise<void>;
}) {
  const composerRef = useRef(null);
  useFailedSendRestore({
    serverProjection: props.projection as ThreadStructure,
    ready: props.ready,
    composerDraftTarget: threadRef,
    composerRef,
    revertTurnCount: () => 0,
    restore: props.restore,
  });
  return null;
}

it("hands each failed run this tab sent to restore once, waiting until the thread is ready", async () => {
  rememberSentMessage(MessageId.make("first-message"));
  rememberSentMessage(MessageId.make("second-message"));
  const restore = vi.fn(async (_decision: FailedSendRestoreDecision) => {});
  const first = failedRun("first");
  await using screen = await render(<Harness projection={first} ready={false} restore={restore} />);
  expect(restore).not.toHaveBeenCalled();

  await screen.rerender(<Harness projection={first} ready restore={restore} />);
  await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  expect(restore.mock.calls[0]![0]).toMatchObject({
    kind: "restore",
    runId: "first-run",
    error: "first rejected",
  });

  // A refreshed projection with the same failure does not restore it again; a new failure does.
  await screen.rerender(<Harness projection={{ ...first }} ready restore={restore} />);
  const second = failedRun("second");
  await screen.rerender(
    <Harness
      projection={{ ...second, runs: [...first.runs, { ...second.runs[0]!, ordinal: 2 }] }}
      ready
      restore={restore}
    />,
  );
  await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
  expect(restore.mock.calls[1]![0]).toMatchObject({ runId: "second-run" });
});

it("leaves a failed run another tab sent alone", async () => {
  const restore = vi.fn(async (_decision: FailedSendRestoreDecision) => {});
  const other = failedRun("other-tab");
  await using screen = await render(<Harness projection={other} ready restore={restore} />);
  rememberSentMessage(MessageId.make("own-message"));
  const own = failedRun("own");
  await screen.rerender(
    <Harness
      projection={{
        runs: [...other.runs, { ...own.runs[0]!, ordinal: 0 }],
        turnItems: [...other.turnItems, ...own.turnItems],
        messages: [...other.messages, ...own.messages],
      }}
      ready
      restore={restore}
    />,
  );
  await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  expect(restore.mock.calls[0]![0]).toMatchObject({ runId: "own-run" });
});
