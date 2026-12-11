import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { ThreadDetailsUsage } from "./ThreadDetailsUsage";

const environmentId = EnvironmentId.make("usage-bar-environment");
const droid = ProviderDriverKind.make("droid");
const claude = ProviderDriverKind.make("claudeAgent");
const droidId = ProviderInstanceId.make("droid");
const checkedAt = "2026-12-10T12:00:00.000Z";
const resetsAt = "2026-12-10T14:00:00.000Z";

function limits(label: string, usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: label.toLowerCase(),
        kind: "session",
        label,
        usedPercent,
        windowDurationMins: 300,
        resetsAt,
      },
    ],
  };
}

const factoryModel = {
  slug: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  isCustom: false,
  capabilities: null,
};
const hubModel = {
  slug: "custom:claude-opus-5-5-hub",
  name: "Opus 5.5 (hub)",
  isCustom: true,
  byok: true,
  capabilities: null,
  endpoint: "http://127.0.0.1:8317",
  routeModelId: "claude-opus-5-5",
};
const inklingModel = {
  slug: "custom:Inkling-2-Mini-(local)-0",
  name: "Inkling 2 Mini (local)",
  isCustom: true,
  byok: true,
  capabilities: null,
  endpoint: "http://127.0.0.1:8347",
  routeModelId: "inkling-2-mini",
};
const unroutedModel = {
  slug: "custom:unrouted",
  name: "Unrouted custom model",
  isCustom: true,
  byok: true,
  capabilities: null,
};

function droidProvider(models: readonly object[]): ServerProvider {
  return {
    instanceId: droidId,
    driver: droid,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: models as ServerProvider["models"],
    slashCommands: [],
    skills: [],
    usageLimits: limits("Standard", 40),
  };
}

const hub: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "CLI Proxy 8317",
  origin: "http://127.0.0.1:8317",
  endpoint: "http://127.0.0.1:8317",
  checkedAt,
  accounts: [
    {
      id: "claude-a.json",
      driver: claude,
      models: ["claude-opus-5-5"],
      usageLimits: limits("Session", 10),
    },
  ],
};

const hubDown: UsageLimitSourceSnapshot = {
  ...hub,
  accounts: [],
  error: "hub unreachable",
};

function usage(model: string, providers: ServerProvider[], sources: UsageLimitSourceSnapshot[]) {
  return (
    <ThreadDetailsUsage
      environmentId={environmentId}
      providerInstanceId={droidId}
      model={model}
      providers={providers}
      sources={sources}
    />
  );
}

it("shows the Factory limits for a model Droid serves itself, not the hub's", async () => {
  await using screen = await render(
    usage(factoryModel.slug, [droidProvider([factoryModel])], [hub]),
  );
  await expect.element(screen.getByText("Standard")).toBeInTheDocument();
  await expect.element(screen.getByText("60%")).toBeInTheDocument();
  await expect.element(screen.getByText("Session")).not.toBeInTheDocument();
});

it("shows the pooled limits of the hub a custom model's endpoint names", async () => {
  await using screen = await render(
    usage(hubModel.slug, [droidProvider([hubModel, factoryModel])], [hub]),
  );
  await expect.element(screen.getByText("Session")).toBeInTheDocument();
  await expect.element(screen.getByText("90%")).toBeInTheDocument();
  await expect.element(screen.getByText("Standard")).not.toBeInTheDocument();
});

it("shows no bar for a custom model whose endpoint is no running hub", async () => {
  await using screen = await render(
    usage(inklingModel.slug, [droidProvider([inklingModel, factoryModel])], [hub]),
  );
  await expect.element(screen.getByText("Session")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Standard")).not.toBeInTheDocument();
});

it("shows no bar, never Factory's, for a custom model with no resolvable route", async () => {
  await using screen = await render(
    usage(unroutedModel.slug, [droidProvider([unroutedModel, factoryModel])], [hub]),
  );
  await expect.element(screen.getByText("Standard")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Session")).not.toBeInTheDocument();
});

it("shows the hub's error as unavailable when the hub is down", async () => {
  await using screen = await render(
    usage(hubModel.slug, [droidProvider([hubModel, factoryModel])], [hubDown]),
  );
  await expect.element(screen.getByText("Unavailable")).toBeInTheDocument();
  await expect.element(screen.getByText("hub unreachable")).toBeInTheDocument();
  await expect.element(screen.getByText("Standard")).not.toBeInTheDocument();
});
