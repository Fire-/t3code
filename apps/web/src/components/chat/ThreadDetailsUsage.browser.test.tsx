import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsUsage } from "./ThreadDetailsUsage";

const environmentId = EnvironmentId.make("usage-bar-environment");
const droid = ProviderDriverKind.make("droid");
const claude = ProviderDriverKind.make("claudeAgent");
const droidId = ProviderInstanceId.make("droid");
const checkedAt = "2026-12-10T12:00:00.000Z";
const resetsAt = "2026-12-10T14:00:00.000Z";
const weeklyResetsAt = "2026-12-13T12:00:00.000Z";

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

// Same window ids, kinds, labels and durations as the hub's Claude reader:
// five_hour is the session, seven_day is the week.
function hubLimits(
  sessionUsedPercent: number,
  weeklyUsedPercent: number,
): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: sessionUsedPercent,
        windowDurationMins: 300,
        resetsAt,
      },
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: weeklyUsedPercent,
        windowDurationMins: 10080,
        resetsAt: weeklyResetsAt,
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
      usageLimits: hubLimits(10, 80),
    },
  ],
};

const hubDown: UsageLimitSourceSnapshot = {
  ...hub,
  accounts: [],
  error: "hub unreachable",
};

// The pace tick on each bar: its inline start is clamp(3px, <time left>%, ...).
function paceMarkers(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("span[style]")].flatMap((marker) => {
    const percent = marker.style.insetInlineStart.match(/^clamp\(3px, (\d+)%/)?.[1];
    return percent === undefined ? [] : [percent];
  });
}

// Upstream folds a row's pace text into the row's accessible name (NVDA browse mode), so read it there.
function rowLabel(container: HTMLElement, label: string): string {
  return (
    [...container.querySelectorAll<HTMLElement>("[aria-label]")]
      .map((element) => element.getAttribute("aria-label") ?? "")
      .find((name) => name.startsWith(`${label}:`)) ?? ""
  );
}

function usage(model: string, providers: ServerProvider[], sources: UsageLimitSourceSnapshot[]) {
  const providersAtom = serverEnvironment.providersValueAtom(environmentId);
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(providersAtom, providers)],
  });
  registry.mount(providersAtom);
  return (
    <RegistryContext value={registry}>
      <ThreadDetailsUsage
        environmentId={environmentId}
        providerInstanceId={droidId}
        model={model}
        cwd={null}
        sources={sources}
      />
    </RegistryContext>
  );
}

it("shows the Factory limits for a model Droid serves itself, not the hub's", async () => {
  await using screen = await render(
    usage(factoryModel.slug, [droidProvider([factoryModel])], [hub]),
  );
  // The row label carries the reading; the collapsed trigger repeats the window label and percent.
  await expect.element(screen.getByLabelText(/^Standard: 60% left/)).toBeInTheDocument();
  await expect.element(screen.getByText("Session")).not.toBeInTheDocument();
});

it("shows the Session and Weekly rows of the hub a custom model's endpoint names, each with its pace", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(Date.parse(checkedAt));
  await using screen = await render(
    usage(hubModel.slug, [droidProvider([hubModel, factoryModel])], [hub]),
  );
  // A group with a weekly window starts collapsed, so open it to read the rows.
  await screen.getByRole("button", { name: /^Claude/ }).click();
  await expect.element(screen.getByLabelText(/^Session: 90% left/)).toBeInTheDocument();
  await expect.element(screen.getByLabelText(/^Weekly: 20% left/)).toBeInTheDocument();
  await expect.poll(() => rowLabel(screen.container, "Session")).toContain("Under pace");
  await expect.poll(() => rowLabel(screen.container, "Weekly")).toContain("Ahead of pace");
  await expect.poll(() => paceMarkers(screen.container)).toEqual(["40", "43"]);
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
  await expect
    .element(screen.getByLabelText("Limits: Unavailable. hub unreachable"))
    .toBeInTheDocument();
  await expect.element(screen.getByText("Standard")).not.toBeInTheDocument();
});
