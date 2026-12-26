import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MemoryFact, MemoryFactRef, MemoryNodeRef } from "@t3tools/contracts/memory";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as MemorySnapshots from "../../../memory/MemorySnapshots.ts";
import * as MemoryStore from "../../../memory/MemoryStore.ts";
import * as MemoryTimeline from "../../../memory/MemoryTimeline.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    MemoryStore.MemoryStore,
    MemorySnapshots.MemorySnapshots,
    MemoryTimeline.MemoryTimeline,
  ],
};

const Fact = Schema.Struct({
  id: MemoryFact.fields.id,
  scope: MemoryFact.fields.scope,
  text: MemoryFact.fields.text,
  status: MemoryFact.fields.status,
  supersededBy: MemoryFact.fields.supersededBy,
});

const TimelineNode = Schema.Struct({
  id: MemoryNodeRef,
  dates: Schema.String,
  /** Null while its summary is pending, or after its threads were deleted. */
  text: Schema.NullOr(Schema.String),
  state: Schema.Literals(["ready", "pending", "deleted"]),
});

const MemorySearchTool = Tool.make("memory_search", {
  ...shared,
  description:
    "Search saved facts, replaced and archived ones included, and summaries of earlier threads. Use it when the user refers to past work, or before you redo something that may already be settled. `scope`: `project` (default) is this project plus global facts, `global` is global facts only, `all` adds other projects. Read a match's thread with t3_thread_read.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    scope: Schema.optionalKey(Schema.Literals(["project", "global", "all"])),
  }),
  success: Schema.Struct({
    facts: Schema.Array(Fact),
    threads: Schema.Array(
      Schema.Struct({
        id: TimelineNode.fields.id,
        dates: TimelineNode.fields.dates,
        text: Schema.String,
        threadId: ThreadId,
        projectId: ProjectId,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Search memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryWriteTool = Tool.make("memory_write", {
  ...shared,
  description:
    "Save one lasting fact for future threads: a preference, a decision and its reason, or a trap to avoid. At most 180 bytes. Not for task progress, anything the repository already says, or secrets. `scope`: `global` for facts about the user or machine, `project` for this project. To correct a fact, pass its id as `supersedes_id`; do not add a second one. This thread's own memory block does not change.",
  parameters: Schema.Struct({
    scope: Schema.Literals(["global", "project"]),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
    supersedes_id: Schema.optionalKey(MemoryFactRef),
  }),
  success: Schema.Struct({
    fact: Fact,
    /** False when higher-priority facts already fill the space new threads get. */
    shownToNewThreads: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Save to memory")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryForgetTool = Tool.make("memory_forget", {
  ...shared,
  description:
    "Archive a fact that is wrong or no longer applies. New threads stop seeing it; search still finds it, marked archived. If the fact changed, use memory_write with `supersedes_id`.",
  parameters: Schema.Struct({
    id: MemoryFactRef,
    reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  }),
  success: Schema.Struct({ fact: Fact }),
})
  .annotate(Tool.Title, "Forget a fact")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MemoryZoomTool = Tool.make("memory_zoom", {
  ...shared,
  description:
    "Expand a line of the memory timeline. `N8+4` returns the two halves it summarizes; `N8+1` returns its thread, to read with t3_thread_read. For another project use the id as shown, such as `P3:N12+1`.",
  parameters: Schema.Struct({ node_id: MemoryNodeRef }),
  success: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("branch"),
      node: TimelineNode,
      children: Schema.Array(TimelineNode),
    }),
    Schema.Struct({
      kind: Schema.Literal("thread"),
      node: TimelineNode,
      threadId: ThreadId,
      title: Schema.String,
      firstRun: Schema.Int,
      lastRun: Schema.Int,
    }),
  ]),
})
  .annotate(Tool.Title, "Expand memory timeline")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const MemoryToolkit = Toolkit.make(
  MemorySearchTool,
  MemoryWriteTool,
  MemoryForgetTool,
  MemoryZoomTool,
);
