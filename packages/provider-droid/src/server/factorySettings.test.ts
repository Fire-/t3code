import { isModelPrivate } from "@t3tools/contracts/model";
import { describe, expect, it } from "vite-plus/test";

import { droidModelPrivateByDefault, parseDroidCustomModelRoutes } from "./factorySettings.ts";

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

describe("droidModelPrivateByDefault", () => {
  const routes =
    parseDroidCustomModelRoutes(
      JSON.stringify({
        customModels: [
          {
            displayName: "Inkling 2 Mini (local)",
            model: "inkling-2-mini",
            provider: "generic-chat-completion-api",
            baseUrl: "http://127.0.0.1:8347/v1",
          },
          {
            displayName: "Opus 5.5 (hub)",
            model: "claude-opus-5-5",
            provider: "anthropic",
            baseUrl: "http://127.0.0.1:8317",
          },
          {
            id: "lan-box",
            model: "qwen",
            provider: "generic-chat-completion-api",
            baseUrl: "http://192.168.1.20:1234/v1",
          },
          {
            id: "studio",
            model: "qwen",
            provider: "generic-chat-completion-api",
            baseUrl: "http://studio.local:1234/v1",
          },
          {
            id: "rented",
            model: "qwen",
            provider: "generic-chat-completion-api",
            baseUrl: "https://inference.example.com/v1",
          },
          {
            id: "openai-proxy",
            model: "gpt",
            provider: "openai",
            baseUrl: "http://10.0.0.5:8080/v1",
          },
        ],
      }),
    ) ?? [];

  it("is on for a local model server on this machine or the LAN", () => {
    expect(droidModelPrivateByDefault(routes, "custom:Inkling-2-Mini-(local)-0")).toBe(true);
    expect(droidModelPrivateByDefault(routes, "lan-box")).toBe(true);
    expect(droidModelPrivateByDefault(routes, "studio")).toBe(true);
  });

  it("is off for a public host, a cloud provider's proxy on a local host, and an unknown model", () => {
    expect(droidModelPrivateByDefault(routes, "rented")).toBe(false);
    expect(droidModelPrivateByDefault(routes, "custom:Opus-5.5-(hub)-1")).toBe(false);
    expect(droidModelPrivateByDefault(routes, "openai-proxy")).toBe(false);
    expect(droidModelPrivateByDefault(routes, "claude-opus-5-5")).toBe(false);
  });

  it("gives way to the user's saved choice either way", () => {
    const local = "custom:Inkling-2-Mini-(local)-0";
    const byDefault = droidModelPrivateByDefault(routes, local);
    expect(isModelPrivate({ [local]: false }, local, byDefault)).toBe(false);
    expect(
      isModelPrivate({ rented: true }, "rented", droidModelPrivateByDefault(routes, "rented")),
    ).toBe(true);
    expect(isModelPrivate({}, local, byDefault)).toBe(true);
    expect(isModelPrivate(undefined, "rented", undefined)).toBe(false);
  });
});
