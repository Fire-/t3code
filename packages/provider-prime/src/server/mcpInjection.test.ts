import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PrimeSettings } from "../settings.ts";
import {
  PRIME_T3_MCP_EXTENSION_FILENAME,
  PRIME_T3_MCP_EXTENSION_SOURCE,
  T3_MCP_BEARER_ENV,
  T3_MCP_BROWSER_TOOLS_ENV,
  T3_MCP_URL_ENV,
  T3_PRIME_RUNTIME_MODE_ENV,
  T3_PRIME_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";
import {
  buildPrimeRpcLaunch,
  materializePrimeT3McpExtension,
  resolvePrimeLaunchArgs,
} from "./mcpInjection.ts";

const decodePrimeSettings = Schema.decodeSync(PrimeSettings);
const threadId = ThreadId.make("thread-prime-t3-mcp");

const mcpSession = {
  environmentId: EnvironmentId.make("environment-prime-t3-mcp"),
  threadId,
  providerSessionId: "mcp-session-prime",
  providerInstanceId: ProviderInstanceId.make("prime-agent"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-prime-token",
  browserToolsAvailable: true,
};

describe("prime-agent T3 MCP injection", () => {
  it("always adds the permission bridge and configures MCP when available", () => {
    const resolvedArgs = resolvePrimeLaunchArgs(
      "--extension=/home/user/.prime/agent/extensions/demo.ts --session-dir=/tmp/prime-sessions --provider=anthropic --model=claude-sonnet --tools='' --goal-token-budget=5000 --extension-flag=kept",
    );
    assert.isTrue(resolvedArgs.ok);
    if (!resolvedArgs.ok) return;
    const launch = buildPrimeRpcLaunch({
      launchArgs: resolvedArgs.args,
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/prime-t3-mcp-extension.ts",
      runtimeMode: "approval-required",
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--extension",
      "/home/user/.prime/agent/extensions/demo.ts",
      "--session-dir",
      "/tmp/prime-sessions",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "--tools",
      "",
      "--goal-token-budget",
      "5000",
      "--extension-flag=kept",
      "-e",
      "/tmp/cache/prime-t3-mcp-extension.ts",
    ]);
    assert.notInclude(launch.args, "--no-extensions");
    assert.equal(launch.env[T3_MCP_URL_ENV], "http://127.0.0.1:43123/mcp");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-prime-token");
    assert.equal(launch.env[T3_PRIME_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(
      launch.env[T3_PRIME_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/prime-t3-mcp-extension.ts",
    );

    for (const preview of [false, true]) {
      const gated = buildPrimeRpcLaunch({
        launchArgs: [],
        environment: {},
        extensionPath: "/tmp/extension.ts",
        mcpSession: { ...mcpSession, capabilities: new Set(preview ? ["preview" as const] : []) },
      });
      assert.equal(gated.env[T3_MCP_BROWSER_TOOLS_ENV], preview ? "1" : "0");
    }

    const permissionOnly = buildPrimeRpcLaunch({
      launchArgs: [],
      environment: {
        [T3_MCP_URL_ENV]: "http://127.0.0.1:9999/stale",
        [T3_MCP_BEARER_ENV]: "stale-token",
        [T3_MCP_BROWSER_TOOLS_ENV]: "1",
        [T3_PRIME_MCP_EXTENSION_PATH_ENV]: "/stale/extension.ts",
      },
      mcpSession: undefined,
      extensionPath: "/tmp/cache/prime-t3-mcp-extension.ts",
      runtimeMode: "auto-accept-edits",
    });
    assert.deepEqual(permissionOnly.args, [
      "--mode",
      "rpc",
      "-e",
      "/tmp/cache/prime-t3-mcp-extension.ts",
    ]);
    assert.isFalse(permissionOnly.hasT3Mcp);
    assert.isUndefined(permissionOnly.env[T3_MCP_URL_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BEARER_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BROWSER_TOOLS_ENV]);
    assert.equal(permissionOnly.env[T3_PRIME_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(
      permissionOnly.env[T3_PRIME_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/prime-t3-mcp-extension.ts",
    );
  });

  it("falls back to Prime's first supported mode for legacy auto threads", () => {
    const launch = buildPrimeRpcLaunch({
      launchArgs: [],
      environment: {},
      mcpSession: undefined,
      extensionPath: "/tmp/cache/prime-t3-mcp-extension.ts",
      runtimeMode: "auto",
    });

    assert.equal(launch.env[T3_PRIME_RUNTIME_MODE_ENV], "approval-required");
  });

  it("forces tools and user extensions off for unattended text generation", () => {
    const launch = buildPrimeRpcLaunch({
      launchArgs: [
        "--tools",
        "read,write",
        "--extension",
        "/home/user/.prime/agent/extensions/demo.ts",
        "--extension=./second.ts",
        "--provider",
        "anthropic",
      ],
      environment: { [T3_PRIME_RUNTIME_MODE_ENV]: "full-access" },
      mcpSession,
      extensionPath: "/tmp/cache/prime-t3-mcp-extension.ts",
      ephemeral: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--provider",
      "anthropic",
      "--no-extensions",
      "--no-tools",
    ]);
    assert.isFalse(launch.hasT3Mcp);
    assert.isUndefined(launch.env[T3_PRIME_RUNTIME_MODE_ENV]);
    assert.deepInclude(resolvePrimeLaunchArgs("--mode text"), {
      ok: false,
      message: "Prime launch argument '--mode' is controlled by T3 Code and cannot be overridden.",
    });
    assert.deepInclude(resolvePrimeLaunchArgs("--resume old.jsonl"), { ok: false });
    assert.deepInclude(resolvePrimeLaunchArgs("prompt prime-agent immediately"), { ok: false });
    assert.deepInclude(resolvePrimeLaunchArgs("--plan @instructions.md"), { ok: false });
  });

  it.each([
    ["--mode text", "--mode"],
    ["--resume /sessions/old.jsonl", "--resume"],
    ["-r /sessions/old.jsonl", "-r"],
    ["--resume=/sessions/old.jsonl", "--resume"],
    ["--no-session", "--no-session"],
    ["--fork /sessions/old.jsonl", "--fork"],
    ["--continue", "--continue"],
    ["--daemon-socket /tmp/private.sock", "--daemon-socket"],
    ["--daemon-socket=/tmp/private.sock", "--daemon-socket"],
    ["--cwd /elsewhere", "--cwd"],
    ["--print hello", "--print"],
    ["--export out.html", "--export"],
  ])("[VAL-LAUNCH-001] rejects reserved launch argument %s", (launchArgs, reserved) => {
    assert.deepInclude(resolvePrimeLaunchArgs(launchArgs), {
      ok: false,
      message: `Prime launch argument '${reserved}' is controlled by T3 Code and cannot be overridden.`,
    });
  });

  it("[VAL-LAUNCH-001] passes Prime's own launch arguments through and never adds Pi-only flags", () => {
    const resolved = resolvePrimeLaunchArgs(
      "--offline --autonomous --autonomous-max-turns=4 --goal 'ship it' --skill review --thinking high",
    );
    assert.deepEqual(resolved, {
      ok: true,
      args: [
        "--offline",
        "--autonomous",
        "--autonomous-max-turns",
        "4",
        "--goal",
        "ship it",
        "--skill",
        "review",
        "--thinking",
        "high",
      ],
    });
    if (!resolved.ok) return;
    const launch = buildPrimeRpcLaunch({
      launchArgs: resolved.args,
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/prime-t3-mcp-extension.ts",
      runtimeMode: "full-access",
    });
    assert.deepEqual(launch.args.slice(0, 2), ["--mode", "rpc"]);
    assert.deepEqual(launch.args.slice(-2), ["-e", "/tmp/cache/prime-t3-mcp-extension.ts"]);
    for (const flag of [
      "--session",
      "--approve",
      "--no-approve",
      "--exclude-tools",
      "--name",
      "--tui-mode",
      "--use-theme",
      "--daemon-socket",
      "--no-skills",
      "--no-context-files",
      "--no-extensions",
    ]) {
      assert.notInclude(launch.args, flag);
    }
    // Pi's short aliases for flags Prime lacks are not Prime flags.
    for (const piOnly of ["-xt read", "-n review", "-a", "-na"]) {
      assert.isFalse(resolvePrimeLaunchArgs(piOnly).ok, piOnly);
    }
  });

  it.each([
    {
      launchArgs: "\u00a0--session-dir /tmp/prime-history\u00a0",
      sessionDir: "/tmp/prime-history",
    },
    { launchArgs: " --session-dir /tmp/prime-history\\  ", sessionDir: "/tmp/prime-history " },
  ])("drops unescaped edge padding from $launchArgs", ({ launchArgs, sessionDir }) => {
    const settings = decodePrimeSettings({ launchArgs });
    assert.deepInclude(resolvePrimeLaunchArgs(settings.launchArgs), {
      ok: true,
      args: ["--session-dir", sessionDir],
    });
  });

  it("rejects --provider without --model, which Prime refuses at startup", () => {
    const rejection = {
      ok: false,
      message: "Prime launch argument '--provider' requires '--model'.",
    };
    assert.deepInclude(resolvePrimeLaunchArgs("--provider openrouter"), rejection);
    assert.deepInclude(resolvePrimeLaunchArgs("--provider=openrouter --models gpt-6"), rejection);
    assert.isTrue(resolvePrimeLaunchArgs("--provider openrouter --model=deepseek/v4").ok);
    assert.isTrue(resolvePrimeLaunchArgs("--model deepseek/v4").ok);
  });

  it.effect("materializes the MCP bridge with namespaced tool registration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prime-extensions-" });
      const mcpDest = yield* materializePrimeT3McpExtension(cacheDir);
      assert.isTrue(mcpDest.endsWith(PRIME_T3_MCP_EXTENSION_FILENAME));
      const mcpSource = yield* fs.readFileString(mcpDest);
      assert.include(mcpSource, "export default async function t3McpExtension");
      assert.include(mcpSource, "before_agent_start");
      assert.include(mcpSource, 'pi.on("tool_call"');
      assert.include(mcpSource, "Allow ${event.toolName}?");
      assert.include(mcpSource, '"mcp-protocol-version"');
      assert.include(mcpSource, '"tools/call"');
      assert.include(mcpSource, "mcp__t3-code__");
      assert.include(mcpSource, "mcp__t3_code__");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("materializePrimeT3McpExtension", () => {
  // A launch reads the extension while another materializes it; a truncate-then-write exposes an
  // empty or partial permission hook.
  it.live("never exposes a torn extension file to a concurrent reader", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prime-atomic-" });
      const file = `${directory}/${PRIME_T3_MCP_EXTENSION_FILENAME}`;
      const torn: Array<number> = [];
      const writer = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (let index = 0; index < 120; index += 1) {
            yield* fs.remove(file, { force: true });
            yield* Effect.all(
              [
                materializePrimeT3McpExtension(directory),
                materializePrimeT3McpExtension(directory),
              ],
              { concurrency: "unbounded" },
            );
          }
        }),
      );
      const reader = yield* Effect.forkChild(
        Effect.forever(
          fs.readFileString(file).pipe(
            Effect.option,
            Effect.tap((text) =>
              Effect.sync(() => {
                // Missing between writes is fine; a successful read must be complete.
                if (
                  Option.isSome(text) &&
                  text.value.length !== PRIME_T3_MCP_EXTENSION_SOURCE.length
                ) {
                  torn.push(text.value.length);
                }
              }),
            ),
          ),
        ),
      );
      yield* Fiber.join(writer);
      yield* Fiber.interrupt(reader);
      assert.deepEqual(torn, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
