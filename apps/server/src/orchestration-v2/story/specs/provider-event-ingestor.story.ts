import { assert, describe, it } from "@effect/vitest";
import {
  type OrchestrationV2DomainEvent,
  ProviderInstanceId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Provider Event Ingestion", () => {
  const story = Story.make({ name: "provider-event-ingestor" });

  it.effect("shows a failed turn as one error item with the provider's last retry", () => {
    const t1 = Thread.ref("failed-terminal");
    return story(
      Story.runningTurn(t1, "think harder"),
      // The provider retries for a while before giving up.
      Story.advance("10 seconds"),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Invalid reasoning effort.",
          class: "validation_error",
          code: "invalid_request",
          retry: { attempt: 3, maxAttempts: 3, retryDelayMs: 2_000, startedMsAgo: 5_000 },
        }),
      ),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        const errors = p.visibleTurnItems.flatMap(({ item }) =>
          item.type === "error" ? [item] : [],
        );
        assert.lengthOf(errors, 1);
        const [error] = errors;
        assert.equal(error?.failure.message, "Invalid reasoning effort.");
        assert.equal(error?.failure.code, "invalid_request");
        assert.deepEqual(error?.retry, { attempt: 3, maxAttempts: 3, retryDelayMs: 2_000 });
        // The error row starts when the provider began retrying, not when it gave up.
        const startedAt = error?.startedAt;
        const completedAt = error?.completedAt;
        assert.isTrue(startedAt != null && completedAt != null);
        if (startedAt == null || completedAt == null) return;
        assert.equal(
          DateTime.toEpochMillis(completedAt) - DateTime.toEpochMillis(startedAt),
          5_000,
        );
      }),
    );
  });

  it.effect(
    "cancels live approvals and questions at turn end and keeps message questions open",
    () => {
      const t1 = Thread.ref("questions-at-turn-end");
      return story(
        Story.runningTurn(t1, "ask me things"),
        Story.emit(
          Provider.turnItem(t1, {
            id: "approval-card",
            type: "approval_request",
            requestId: RuntimeRequestId.make("approval"),
            requestKind: "command",
            status: "waiting",
          }),
        ),
        Story.emit(Provider.approvalRequest(t1, { id: "approval" })),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),
        Story.emit(Provider.userInputRequest(t1, { id: "q-message", responseMode: "message" })),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
        Story.projection(t1, (p) => {
          const status = (id: string) =>
            p.runtimeRequests.find((request) => request.id === id)?.status;
          // The provider reported only turn.terminal; the server ended the stored provider turn from it.
          assert.equal(p.providerTurns[0]?.status, "completed");
          assert.isNotNull(p.providerTurns[0]?.completedAt);
          assert.equal(status("approval"), "cancelled");
          assert.equal(
            p.turnItems.find((item) => item.id === "approval-card")?.status,
            "cancelled",
          );
          assert.equal(status("q-live"), "cancelled");
          // A message-mode question is answered by the next user message, so it stays open.
          assert.equal(status("q-message"), "pending");
        }),
        Story.when(Thread.settle(t1)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),
      );
    },
  );

  it.effect("settles a failed run's background command when a later run reports it", () => {
    const t1 = Thread.ref("inherited-background-command");
    return story(
      Story.runningTurn(t1, "start a long build"),
      Story.emit(Provider.commandItem(t1, { id: "bg-build", command: "sleep 60" })),
      // The root turn fails while its background command keeps running.
      Story.emit(Provider.turnFailed(t1, { message: "root failed", childTurnsContinue: true })),
      Story.projection(t1, (p) =>
        assert.equal(p.turnItems.find((item) => item.id === "bg-build")?.status, "running"),
      ),
      Story.when(Thread.send(t1, "check on it")),
      Story.turnStarts(t1, "check on it"),
      // The provider reports the earlier run's command finishing during the new run.
      Story.emit(
        Provider.fromPreviousTurn(
          Provider.commandItem(t1, { id: "bg-build", command: "sleep 60", status: "completed" }),
        ),
      ),
      Story.projection(t1, (p) => {
        const build = p.turnItems.find((item) => item.id === "bg-build");
        assert.equal(build?.status, "completed");
        assert.equal(build?.runId, p.runs[0]?.id);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
    );
  });

  it.effect(
    "updates a native workflow member's title and model without recreating the saved thread",
    () => {
      const parent = Thread.ref("workflow-metadata-parent");
      const coordinator = Thread.ref("workflow-metadata-coordinator");
      const member = Thread.ref("workflow-metadata-member");
      const codex = ProviderInstanceId.make("codex");
      return story(
        Story.runningTurn(parent, "run a review workflow"),
        Story.emit(
          Provider.nativeChild(parent, {
            child: coordinator,
            status: "running",
            members: [member],
          }),
        ),
        Story.emit(
          Provider.nativeGrandchild(parent, {
            parent: coordinator,
            child: member,
            title: "Inspect checkout",
          }),
        ),
        // The user archives the member while the workflow still reports it.
        Story.when(Thread.archive(member)),
        Story.emit(
          Provider.nativeGrandchild(parent, {
            parent: coordinator,
            child: member,
            title: "Review checkout",
          }),
        ),
        Story.emit(
          Provider.nativeGrandchild(parent, {
            parent: coordinator,
            child: member,
            title: "Review checkout",
            modelSelection: { instanceId: codex, model: "gpt-6.1-sol" },
          }),
        ),
        // Reporting the same metadata again stores nothing.
        Story.emit(
          Provider.noWait(
            Provider.nativeGrandchild(parent, {
              parent: coordinator,
              child: member,
              title: "Review checkout",
              modelSelection: { instanceId: codex, model: "gpt-6.1-sol" },
            }),
          ),
        ),
        Story.projection(member, (p) => {
          assert.equal(p.thread.title, "Review checkout");
          assert.equal(p.thread.modelSelection.model, "gpt-6.1-sol");
          assert.isNotNull(p.thread.archivedAt);
          assert.equal(p.thread.lineage.parentThreadId, coordinator);
        }),
        Story.events(member, (events) =>
          assert.deepEqual(
            events
              .map((event) => event.type)
              .filter((type) => type === "thread.created" || type === "thread.metadata-updated"),
            ["thread.created", "thread.metadata-updated", "thread.metadata-updated"],
          ),
        ),
        Story.emit(Provider.nativeChild(parent, { child: coordinator, status: "completed" })),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );
  it.effect("a new todo list supersedes the thread's lists from earlier runs", () => {
    const t1 = Thread.ref("todo-supersede");
    const todoList = (id: string, status?: "completed") =>
      Provider.plan(t1, {
        id,
        kind: "todo_list",
        steps: [{ id: "todo-0", text: `Step of ${id}`, status: "pending" }],
        ...(status === undefined ? {} : { status }),
      });
    const turn = (text: string, id: string) => [
      Story.when(Thread.send(t1, text)),
      Story.turnStarts(t1, text),
      Story.emit(todoList(id)),
    ];
    let planUpdates = 0;
    const countPlanUpdates = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      events.filter((event) => event.type === "plan.updated").length;
    return story(
      Story.when(Thread.create(t1)),
      ...turn("first", "plan:first"),
      Story.emit(Provider.turnCompleted(t1)),
      ...turn("second", "plan:second"),
      Story.emit(Provider.turnCompleted(t1)),
      ...turn("third", "plan:third"),
      Story.events(t1, (events) => {
        planUpdates = countPlanUpdates(events);
      }),
      // Finishing the current list retires no list a second time.
      Story.emit(todoList("plan:third", "completed")),
      Story.events(t1, (events) => assert.equal(countPlanUpdates(events), planUpdates + 1)),
      Story.projection(t1, (p) => {
        const status = new Map<string, string>(p.plans.map((plan) => [plan.id, plan.status]));
        assert.equal(status.get("plan:first"), "superseded");
        assert.equal(status.get("plan:second"), "superseded");
        assert.equal(status.get("plan:third"), "completed");
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });
});
