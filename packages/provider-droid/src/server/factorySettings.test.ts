import { describe, expect, it } from "vite-plus/test";

import { parseDroidCustomModelRoutes } from "./factorySettings.ts";

describe("parseDroidCustomModelRoutes", () => {
  it("projects only model, provider, and hub origin, and drops credentials", () => {
    const text = JSON.stringify({
      customModels: [
        {
          model: "claude-opus-5-5",
          provider: "anthropic",
          baseUrl: "http://127.0.0.1:8317/v1",
          apiKey: "FIXTURE-NOT-A-KEY",
          apiKeyHelper: "/fixture/helper",
        },
        {
          model: "inkling-2-mini",
          provider: "generic-chat-completion-api",
          baseUrl: "http://127.0.0.1:8347/v1",
        },
      ],
    });
    const routes = parseDroidCustomModelRoutes(text);
    expect(routes).toEqual([
      { model: "claude-opus-5-5", provider: "anthropic", endpoint: "http://127.0.0.1:8317" },
      {
        model: "inkling-2-mini",
        provider: "generic-chat-completion-api",
        endpoint: "http://127.0.0.1:8347",
      },
    ]);
    expect(JSON.stringify(routes)).not.toContain("FIXTURE-NOT-A-KEY");
    expect(JSON.stringify(routes)).not.toContain("/fixture/helper");
  });

  it("keeps each custom model's Droid id, deriving it like Droid when settings omit one", () => {
    const routes = parseDroidCustomModelRoutes(
      JSON.stringify({
        customModels: [
          {
            model: "inkling-2-mini",
            displayName: "Inkling 2 Mini (local)",
            provider: "generic-chat-completion-api",
            baseUrl: "http://127.0.0.1:8347/v1",
          },
          {
            id: "custom:claude-opus-5-5-hub",
            model: "claude-opus-5-5",
            displayName: "Opus 5.5 (hub)",
            provider: "anthropic",
            baseUrl: "http://127.0.0.1:8317/v1",
          },
        ],
      }),
    );
    expect(routes?.map((route) => [route.id, route.model])).toEqual([
      ["custom:Inkling-2-Mini-(local)-0", "inkling-2-mini"],
      ["custom:claude-opus-5-5-hub", "claude-opus-5-5"],
    ]);
  });

  it("returns undefined when the settings text is not JSON", () => {
    expect(parseDroidCustomModelRoutes("{ not json")).toBeUndefined();
  });
});
