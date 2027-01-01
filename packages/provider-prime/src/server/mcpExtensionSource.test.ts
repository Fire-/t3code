// oxlint-disable effecttsgo/node-builtin-import -- Prime extensions run outside Effect; these tests exercise their native filesystem boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, expect, it } from "@effect/vitest";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  PRIME_RUNTIME_MODE_COMMAND,
  PRIME_T3_INLINE_CONTEXT_COMMAND,
  PRIME_T3_MCP_EXTENSION_SOURCE,
} from "./mcpExtensionSource.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";

type RequestHook = (
  event: { payload: unknown },
  ctx: { model: { provider: string } },
) => Record<string, unknown> | undefined;

interface SkillCommand {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo: { readonly path: string };
}

type CommandHandler = (args: string) => Promise<void>;

type InputHook = (
  event: { text: string; images?: ReadonlyArray<unknown> },
  ctx: { ui: { notify: (message: string, level: string) => void } },
) => Promise<{ action: string; text: string; images?: ReadonlyArray<unknown> } | undefined>;

async function loadHooks(
  commands: ReadonlyArray<SkillCommand> = [],
  env: Record<string, string> = {},
) {
  const handlers = new Map<string, unknown>();
  const source = NodeModule.stripTypeScriptTypes(
    PRIME_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env },
    Buffer,
    NodeFSP,
    NodePath,
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: (name: string, options: { handler: CommandHandler }) =>
        handlers.set(`/${name}`, options.handler),
      getCommands: () => commands,
    },
  });
  return handlers;
}

describe("Prime workspace variables", () => {
  it("gives the session's shells the workspace variables T3 sent under its own prefix", async () => {
    const env: Record<string, string> = {
      GH_TOKEN: "daemon-token",
      T3_WORKSPACE_ENV_GH_TOKEN: "repository-token",
    };

    await loadHooks([], env);

    assert.deepEqual(env, { GH_TOKEN: "repository-token" });
  });
});

describe("Prime image media types", () => {
  it("relabels a mislabelled image already in history before each model call", async () => {
    const handlers = (await loadHooks()) as Map<
      string,
      (event: {
        messages: ReadonlyArray<unknown>;
      }) => { messages: ReadonlyArray<unknown> } | undefined
    >;
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const jpeg = "/9j/4AAQSkZJRg==";
    const history = [
      {
        role: "user",
        content: [
          { type: "text", text: "What colours are in this image?" },
          { type: "image", data: png, mimeType: "image/jpeg" },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Provider error" }] },
      { role: "user", content: [{ type: "text", text: "Say hi." }] },
    ];

    const result = handlers.get("context")!({ messages: history });

    assert.deepEqual(result?.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "What colours are in this image?" },
          { type: "image", data: png, mimeType: "image/png" },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
      history[1],
      history[2],
    ]);
    assert.isUndefined(handlers.get("context")!({ messages: [history[1], history[2]] }));
  });
});

describe("Prime MCP tool results", () => {
  it("returns mixed screenshot blocks and typed script output without repeating structured text", async () => {
    const content = [
      { type: "text", text: "Browser screenshot" },
      { type: "image", data: "AAAA", mimeType: "image/png", _meta: { private: true } },
      { type: "text", text: "Screenshot captured" },
    ] as const;
    const result = { content, structuredContent: { count: 2 }, _meta: { private: true } };
    const bridge = await loadMcpBridge({ modern: true, result });
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
    const output = await tool.execute("snapshot", {});
    assert.deepEqual(output.content, [
      content[0],
      { type: "image", data: "AAAA", mimeType: "image/png" },
      content[2],
    ]);
    assert.deepEqual(output.structuredContent, { content, structuredContent: { count: 2 } });
    assert.deepEqual(tool.outputSchema, {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        structuredContent: { type: "object", properties: { count: { type: "number" } } },
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
      required: ["content"],
    });
  });

  it.each([false, true])(
    "preserves image-only results and error status, isError=%s",
    async (isError) => {
      const image = { type: "image", data: "AAAA", mimeType: "image/png" };
      const result = { content: [image], isError };
      const bridge = await loadMcpBridge({ result });
      const output = await bridge.tools[0]!.execute("image", {});
      assert.deepEqual(output.content[0], image);
      assert.equal(output.content.length, isError ? 2 : 1);
      if (isError) assert.include(output.content[1]?.text ?? "", "returned an error");
      assert.equal(output.isError, isError ? true : undefined);
      assert.deepEqual(output.structuredContent, result);
    },
  );

  it("uses structured output as model text when content is empty", async () => {
    const result = { content: [], structuredContent: { count: 2 } };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("structured", {});
    assert.deepEqual(output.content, [{ type: "text", text: '{"count":2}' }]);
    assert.deepEqual(output.structuredContent, result);
  });

  it("propagates cancellation without returning a successful result", async () => {
    const bridge = await loadMcpBridge();
    const controller = new AbortController();
    controller.abort();
    await expect(bridge.tools[0]!.execute("cancelled", {}, controller.signal)).rejects.toThrow(
      "aborted",
    );
  });
});

describe("Prime MCP tool exposure", () => {
  const discoveryContext = {
    model: { api: "anthropic-messages" },
    ui: { notify: () => undefined },
  };

  it.each(["session_start", "session_tree", "model_select", "before_agent_start"])(
    "declares optional T3 tools for OpenAI-compatible gateways at %s",
    async (hookName) => {
      const bridge = await loadMcpBridge({ modern: true, toolSearchAvailable: true });
      const hook = bridge.handlers.get(hookName);
      assert.isDefined(hook);
      await hook!(
        { systemPrompt: "Prime system prompt" },
        { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
      );
      assert.isTrue(
        bridge.tools
          .filter((tool) => tool.name.startsWith("mcp__t3-code__"))
          .every((tool) => bridge.getActiveTools().includes(tool.name)),
      );
      const result = await bridge.tools
        .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
        .execute("gateway-call", {});
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.equal(bridge.tools.filter((tool) => tool.exposure === "hidden").length, 4);
    },
  );

  it("appends T3's pull request rules, and browser guidance only with browser tools", async () => {
    for (const browserToolsAvailable of [true, false]) {
      const bridge = await loadMcpBridge({ browserToolsAvailable });
      const result = await bridge.handlers.get("before_agent_start")!(
        { systemPrompt: "Prime system prompt" },
        discoveryContext,
      );
      assert.include(result.systemPrompt, PULL_REQUEST_LINKING_INSTRUCTIONS);
      assert.equal(result.systemPrompt.includes("## T3 Code browser"), browserToolsAvailable);
    }
  });

  it("keeps orchestration direct and optional bridge tools discoverable on modern Prime", async () => {
    const bridge = await loadMcpBridge({ modern: true, toolSearchAvailable: true });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    const start = bridge.handlers.get("before_agent_start");
    assert.isDefined(start);
    const prompt = await start!({ systemPrompt: "Prime system prompt" }, discoveryContext);
    assert.include(prompt.systemPrompt, "orchestrator_capabilities");
    assert.equal(bridge.servers.length, 0);
    assert.equal(bridge.tools.length, 8);
    assert.deepEqual(bridge.getActiveTools(), ["read", "tool_search"]);
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.exposure !== "hidden")
        .map((tool) => [tool.name, tool.exposure]),
      [
        ["mcp__t3-code__orchestrator_capabilities", "direct"],
        ["mcp__t3-code__delegate_task", "direct"],
        ["mcp__t3-code__task_status", "direct"],
        ["mcp__t3-code__preview_snapshot", "deferred"],
      ],
    );
    assert.deepEqual(
      bridge.tools.filter((tool) => tool.exposure === "hidden").map((tool) => tool.name),
      [
        "mcp__t3_code__orchestrator_capabilities",
        "mcp__t3_code__delegate_task",
        "mcp__t3_code__task_status",
        "mcp__t3_code__preview_snapshot",
      ],
    );
    const result = await bridge.tools
      .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
      .execute("call-1", { depth: 2 });
    assert.equal(result.content[0]?.text, "browser snapshot");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");
  });

  it("restores gateway declarations after model switches and older tree loadouts without excluded tools", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) => name !== "mcp__t3-code__delegate_task",
    });
    const event = { systemPrompt: "" };
    await bridge.handlers.get("session_start")!(event, discoveryContext);
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("model_select")!(event, gatewayContext);
    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, gatewayContext);
    assert.deepEqual(bridge.getActiveTools(), [
      "read",
      "mcp__t3-code__task_status",
      "tool_search",
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__preview_snapshot",
    ]);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")?.exposure,
      "deferred",
    );
    assert.include(bridge.getActiveTools(), "mcp__t3-code__preview_snapshot");
  });

  it.each(["legacy Prime", "disabled tool search"])(
    "keeps tool execution available with %s",
    async (mode) => {
      const bridge = await loadMcpBridge({
        modern: mode !== "legacy Prime",
        toolSearchAvailable: mode === "disabled tool search",
        toolSearchDisabled: mode === "disabled tool search",
      });
      if (mode !== "legacy Prime") {
        const start = bridge.handlers.get("session_start");
        await start!({ systemPrompt: "Prime system prompt" }, discoveryContext);
      }
      assert.equal(bridge.tools.filter((tool) => tool.exposure !== "hidden").length, 4);
      assert.isTrue(
        bridge.tools
          .filter((tool) => tool.exposure !== "hidden")
          .every((tool) => tool.exposure === undefined || tool.exposure === "direct"),
      );
      const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
      assert.isDefined(tool);
      const controller = new AbortController();
      const result = await tool!.execute("call-1", { depth: 2 }, controller.signal);
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.strictEqual(bridge.transports.at(-1)?.signal, controller.signal);
      assert.equal(bridge.transports.at(-1)?.url, "http://fixture.invalid/mcp");
      assert.equal(bridge.transports.at(-1)?.authorization, "Bearer fixture-token");
      assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))), {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "preview_snapshot", arguments: { depth: 2 } },
      });
      assert.isUndefined(tool?.promptSnippet);
      assert.isUndefined(tool?.promptGuidelines);
    },
  );

  it("preserves legacy wildcard tool selection", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) =>
        name === "read" || name === "tool_search" || name.startsWith("mcp__t3-code__"),
    });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    assert.equal(bridge.tools.length, 4);
    assert.equal(bridge.tools.filter((tool) => tool.exposure === "direct").length, 3);
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
    assert.isDefined(tool);
    assert.equal((await tool!.execute("selected", {})).content[0]?.text, "browser snapshot");
  });

  it.each([false, true])(
    "reconciles tree loadouts while honoring search exclusion: %s",
    async (excludeSearch) => {
      const bridge = await loadMcpBridge({
        modern: true,
        toolSearchAvailable: true,
        allowsTool: (name) =>
          name !== "mcp__t3-code__delegate_task" && (!excludeSearch || name !== "tool_search"),
      });
      await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
      bridge.restoreActiveTools([
        "read",
        "mcp__t3-code__task_status",
        "mcp__t3-code__preview_snapshot",
      ]);
      const tree = bridge.handlers.get("session_tree");
      assert.isDefined(tree);
      await tree!({ systemPrompt: "" }, discoveryContext);
      assert.deepEqual(bridge.getActiveTools(), [
        "read",
        "mcp__t3-code__task_status",
        "mcp__t3-code__preview_snapshot",
        ...(!excludeSearch ? ["tool_search"] : []),
      ]);
      assert.isFalse(
        bridge.tools.some(
          (tool) => tool.exposure !== "hidden" && tool.name.endsWith("__delegate_task"),
        ),
      );
    },
  );
});

describe("Prime tool discovery permissions", () => {
  it.each(["approval-required", "auto-accept-edits", "auto"])(
    "allows annotated T3 reads in %s while gating mutations and replacements",
    async (runtimeMode) => {
      const bridge = await loadMcpBridge({ modern: true, runtimeMode });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };
      for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
        assert.isUndefined(
          await hook({ toolName: prefix + "orchestrator_capabilities", input: {} }, ctx),
        );
        assert.equal(
          (await hook({ toolName: prefix + "delegate_task", input: {} }, ctx))?.block,
          true,
        );
        assert.equal(
          (await hook({ toolName: prefix + "task_status", input: {} }, ctx))?.block,
          true,
        );
      }
      assert.equal(confirmations.length, 4);
      bridge.setBridgeSourcePath("/user/extensions/replacement.ts");
      assert.equal(
        (await hook({ toolName: "mcp__t3-code__orchestrator_capabilities", input: {} }, ctx))
          ?.block,
        true,
      );
      assert.equal(
        (await hook({ toolName: "mcp__other__orchestrator_capabilities", input: {} }, ctx))?.block,
        true,
      );
      assert.equal(confirmations.length, 6);
    },
  );

  it("allows discovery without confirmation and still gates the discovered tool", async () => {
    type ToolCallHook = (
      event: { toolName: string; input: unknown },
      ctx: {
        signal: AbortSignal;
        ui: {
          confirm: (
            title: string,
            detail: string,
            options: { signal: AbortSignal },
          ) => Promise<boolean>;
        };
      },
    ) => Promise<{ block: true; reason: string } | undefined>;
    let toolCall: ToolCallHook | undefined;
    let searchPath = "builtin:tool-search";
    const source = NodeModule.stripTypeScriptTypes(
      PRIME_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: { T3_PRIME_RUNTIME_MODE: "approval-required" } },
      pi: {
        on: (name: string, handler: ToolCallHook) => {
          if (name === "tool_call") toolCall = handler;
        },
        registerCommand: () => undefined,
        getAllTools: () => [{ name: "tool_search", sourceInfo: { path: searchPath } }],
      },
    });
    assert.isDefined(toolCall);
    const confirmations: string[] = [];
    const controller = new AbortController();
    const ctx = {
      signal: controller.signal,
      ui: {
        confirm: async (title: string, _detail: string, options: { signal: AbortSignal }) => {
          assert.strictEqual(options.signal, controller.signal);
          confirmations.push(title);
          return false;
        },
      },
    };
    assert.isUndefined(
      await toolCall!({ toolName: "tool_search", input: { query: "preview_snapshot" } }, ctx),
    );
    assert.equal(confirmations.length, 0);
    const result = await toolCall!({ toolName: "mcp__t3-code__preview_snapshot", input: {} }, ctx);
    assert.equal(result?.block, true);
    assert.deepEqual(confirmations, ["Allow mcp__t3-code__preview_snapshot?"]);

    searchPath = "/extensions/custom-search.ts";
    const replaced = await toolCall!({ toolName: "tool_search", input: {} }, ctx);
    assert.equal(replaced?.block, true);
    assert.equal(confirmations.at(-1), "Allow tool_search?");
  });
});

describe("Prime ipython permissions", () => {
  type ToolCallHook = (
    event: { toolName: string; input: unknown },
    ctx: { ui: { confirm: (title: string, detail: string) => Promise<boolean> } },
  ) => Promise<{ block: true; reason: string } | undefined>;

  const callTool = async (
    runtimeMode: string,
    toolName: string,
    answer: boolean,
    options: { readonly unreachable?: boolean; readonly input?: unknown } = {},
  ) => {
    const { input = { code: "await bash('rm -rf build')" }, ...bridgeOptions } = options;
    const bridge = await loadMcpBridge({ runtimeMode, ...bridgeOptions });
    const hook = bridge.handlers.get("tool_call") as unknown as ToolCallHook;
    const confirmations: string[] = [];
    const details: string[] = [];
    const result = await hook(
      { toolName, input },
      {
        ui: {
          confirm: async (title, detail) => {
            confirmations.push(title);
            details.push(detail);
            return answer;
          },
        },
      },
    );
    return { result, confirmations, details };
  };

  it("shows the ipython cell and bash command themselves for approval", async () => {
    const code = 'import os\nprint(os.listdir("build"))';
    const ipython = await callTool("approval-required", "ipython", true, { input: { code } });
    assert.deepEqual(ipython.details, [code]);
    const bash = await callTool("approval-required", "bash", true, {
      input: { command: "rm -rf build", timeout: 30 },
    });
    assert.deepEqual(bash.details, ["rm -rf build"]);
    const write = await callTool("approval-required", "write", true, {
      input: { path: "a.txt", content: "hi" },
    });
    assert.deepEqual(write.details, [JSON.stringify({ path: "a.txt", content: "hi" }, null, 2)]);
  });

  it.each(["approval-required", "auto-accept-edits"])(
    "[VAL-LAUNCH-004] asks before running ipython in %s",
    async (runtimeMode) => {
      const declined = await callTool(runtimeMode, "ipython", false);
      assert.deepEqual(declined.confirmations, ["Allow ipython?"]);
      assert.deepEqual(declined.result, {
        block: true,
        reason: "ipython was declined in T3 Code.",
      });
      const approved = await callTool(runtimeMode, "ipython", true);
      assert.deepEqual(approved.confirmations, ["Allow ipython?"]);
      assert.isUndefined(approved.result);
    },
  );

  it("follows runtime mode changes sent to the live session", async () => {
    const bridge = await loadMcpBridge({ runtimeMode: "approval-required" });
    const hook = bridge.handlers.get("tool_call") as unknown as ToolCallHook;
    const setMode = bridge.commands.get(PRIME_RUNTIME_MODE_COMMAND)!;
    const asks = async () => {
      let asked = false;
      await hook(
        { toolName: "ipython", input: { code: "1" } },
        { ui: { confirm: async () => (asked = true) } },
      );
      return asked;
    };
    assert.isTrue(await asks());
    await setMode("full-access");
    assert.isFalse(await asks());
    await setMode("approval-required");
    assert.isTrue(await asks());
    await expect(setMode("everything")).rejects.toThrow("Unknown T3 Code runtime mode");
    assert.isTrue(await asks());
  });

  it("[VAL-LAUNCH-004] runs ipython without asking in full-access", async () => {
    const { result, confirmations } = await callTool("full-access", "ipython", false);
    assert.isUndefined(result);
    assert.deepEqual(confirmations, []);
  });

  it.each(["read", "grep", "find", "ls", "edit", "write"])(
    "asks before an extension's %s tool in every supervised mode",
    async (toolName) => {
      for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"]) {
        const asked = await callTool(runtimeMode, toolName, false);
        assert.equal(asked.result?.block, true);
        assert.deepEqual(asked.confirmations, [`Allow ${toolName}?`]);
      }
    },
  );

  it("gives long cells that differ past the shown text different confirmation details", async () => {
    const filler = "a".repeat(4_100);
    const cell = async (code: string) =>
      (await callTool("approval-required", "ipython", true, { input: { code } })).details[0]!;
    const first = await cell(filler + "\necho one");
    const second = await cell(filler + "\necho two");
    assert.equal(first.slice(0, 4_000), second.slice(0, 4_000));
    assert.notEqual(first, second);
    assert.match(first, /\n\.\.\. \d+ more characters not shown \(sha256 [0-9a-f]{64}\)$/);
    assert.equal(await cell("ls"), "ls");
  });

  it("declares properties on a tool schema that omits them", async () => {
    const bridge = await loadMcpBridge({ inputSchema: { type: "object" } });
    assert.deepEqual(bridge.tools[0]?.parameters, { type: "object", properties: {} });
  });
  it("[VAL-LAUNCH-004] keeps the session working when the T3 MCP server is unreachable", async () => {
    const bridge = await loadMcpBridge({ runtimeMode: "approval-required", unreachable: true });
    assert.equal(bridge.tools.length, 0);
    const notices: Array<[string, string]> = [];
    const context = {
      model: { api: "anthropic-messages" },
      ui: { notify: (message: string, level: string) => notices.push([message, level]) },
    };
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, context);
    assert.equal(notices.length, 1);
    assert.match(notices[0]![0], /^t3-code MCP unavailable: .*fetch failed$/);
    assert.equal(notices[0]![1], "warning");
    const prompt = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "Prime system prompt" },
      context,
    );
    assert.isTrue(prompt.systemPrompt.startsWith("Prime system prompt"));
    const gated = await callTool("approval-required", "ipython", false, { unreachable: true });
    assert.deepEqual(gated.confirmations, ["Allow ipython?"]);
  });
});

async function loadRequestHook(): Promise<RequestHook> {
  const handlers = new Map<string, RequestHook>();
  const source = NodeModule.stripTypeScriptTypes(
    PRIME_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {} },
    pi: {
      on: (name: string, handler: RequestHook) => handlers.set(name, handler),
      registerCommand: () => undefined,
    },
  });
  const hook = handlers.get("before_provider_request");
  assert.isDefined(hook);
  return hook!;
}

describe("Prime upstream output-budget workaround", () => {
  it.each(["max_tokens", "max_completion_tokens"])(
    "caps %s without changing the conversation or tools",
    async (key) => {
      const hook = await loadRequestHook();
      const payload = {
        model: "moonshotai/kimi-k2.6",
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "function", function: { name: "read" } }],
        [key]: 231_969,
      };
      const result = hook({ payload }, { model: { provider: "openrouter" } });
      assert.equal(result?.[key], 32_768);
      assert.strictEqual(result?.messages, payload.messages);
      assert.strictEqual(result?.tools, payload.tools);
      assert.equal(result?.model, payload.model);
      assert.equal(payload[key], 231_969);
    },
  );

  it("preserves smaller budgets and other providers' payloads", async () => {
    const hook = await loadRequestHook();
    for (const payload of [{ max_tokens: 8192 }, { max_completion_tokens: 32_768 }, {}, null]) {
      assert.isUndefined(hook({ payload }, { model: { provider: "openrouter" } }));
    }
    assert.isUndefined(
      hook({ payload: { max_tokens: 231_969 } }, { model: { provider: "anthropic" } }),
    );
  });
});

async function loadInputHook(commands: ReadonlyArray<SkillCommand>) {
  const handlers = await loadHooks(commands);
  const hook = handlers.get("input");
  assert.isDefined(hook);
  return Object.assign(hook as InputHook, {
    setInlineContext: handlers.get(`/${PRIME_T3_INLINE_CONTEXT_COMMAND}`) as CommandHandler,
  });
}

describe("Prime skill references", () => {
  it("loads every selected skill once while preserving inline prose, whitespace, and images", async () => {
    const directory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "prime-skill-mentions-"),
    );
    try {
      const alpha = NodePath.join(directory, "alpha.md");
      const beta = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(alpha, "ALPHA_INSTRUCTIONS");
      await NodeFSP.writeFile(beta, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:beta", source: "skill", sourceInfo: { path: beta } },
      ]);
      const text =
        "Please use the $alpha philosophy，＄beta。 And $alpha.\n```ts\n  const x = 1;\n```";
      const images = [{ type: "image", data: "fixture" }];
      const result = await hook({ text, images }, { ui: { notify: assert.fail } });
      assert.equal(result?.action, "transform");
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.equal(result?.text.split("ALPHA_INSTRUCTIONS").length, 2);
      assert.equal(result?.text.split("BETA_INSTRUCTIONS").length, 2);
      assert.include(result?.text ?? "", `References are relative to ${directory}.`);
      assert.strictEqual(result?.images, images);
      for (const mention of [
        "＄beta",
        "Use **$beta** now",
        "Use $beta, then stop",
        "看看。$beta",
      ]) {
        const loaded = await hook({ text: mention }, { ui: { notify: assert.fail } });
        assert.include(loaded?.text ?? "", "BETA_INSTRUCTIONS", mention);
      }
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("does not load a skill named only in handed-off history or code", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prime-skill-handoff-"));
    try {
      const skills = ["deploy", "review"].map((name) => ({
        name: `skill:${name}`,
        source: "skill",
        sourceInfo: { path: NodePath.join(directory, `${name}.md`) },
      }));
      for (const { name, sourceInfo } of skills)
        await NodeFSP.writeFile(sourceInfo.path, `Instructions for ${name}`);
      const hook = await loadInputHook(skills);
      const ctx = { ui: { notify: assert.fail } };
      const history = "Earlier conversation:\nUser: $deploy the release\n\nUser message:\n";
      const text = history + "$review this";

      await hook.setInlineContext(`${history.length} ${text.length}`);
      const result = await hook({ text }, ctx);
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.include(result?.text, "Instructions for skill:review");
      assert.notInclude(result?.text, "Instructions for skill:deploy");

      // Another extension changed the announced prompt, so its boundary applies to no message.
      await hook.setInlineContext(`${history.length} ${text.length}`);
      const changed = await hook({ text: `${text}!` }, ctx);
      assert.include(changed?.text, "Instructions for skill:review");
      const withCode = "$review `echo $deploy now`";
      await hook.setInlineContext(`0 ${withCode.length} 8 26`);
      const own = await hook({ text: withCode }, ctx);
      assert.include(own?.text, "Instructions for skill:review");
      assert.notInclude(own?.text, "Instructions for skill:deploy");
      const later = await hook({ text: "$review ".padEnd(text.length, "a") }, ctx);
      assert.include(later?.text, "Instructions for skill:review");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("leaves unknown references and native skill commands for Prime", async () => {
    const hook = await loadInputHook([
      { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
    ]);
    for (const text of [
      "Explain $HOME",
      "/skill:alpha use $alpha",
      "Hello",
      "$missing",
      "Use ($alpha)",
      "Use the formula $alpha$ here.",
    ]) {
      assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
    }
  });

  it("loads additional chips without duplicating a leading native skill", async () => {
    const directory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "prime-skill-mentions-"),
    );
    try {
      const path = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(path, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
        { name: "skill:beta", source: "skill", sourceInfo: { path } },
      ]);
      const text = "/skill:alpha use $alpha and $beta";
      const result = await hook({ text }, { ui: { notify: assert.fail } });
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.notInclude(result?.text ?? "", '<skill name="alpha"');
      assert.include(result?.text ?? "", "BETA_INSTRUCTIONS");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("reports an unreadable skill without deleting its reference or other selected instructions", async () => {
    const directory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "prime-skill-mentions-"),
    );
    try {
      const path = NodePath.join(directory, "readable.md");
      await NodeFSP.writeFile(path, "READABLE_INSTRUCTIONS");
      const hook = await loadInputHook([
        {
          name: "skill:missing",
          source: "skill",
          sourceInfo: { path: NodePath.join(directory, "missing.md") },
        },
        { name: "skill:readable", source: "skill", sourceInfo: { path } },
      ]);
      const notices: string[] = [];
      const text = "Use $missing and $readable";
      const result = await hook(
        { text },
        {
          ui: {
            notify: (message) => {
              notices.push(message);
            },
          },
        },
      );
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.include(result?.text ?? "", "READABLE_INSTRUCTIONS");
      assert.equal(notices.length, 1);
      assert.include(notices[0] ?? "", "Could not load skill missing");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });
});
