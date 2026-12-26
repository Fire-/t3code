import {
  DEFAULT_MODEL_BY_PROVIDER,
  type CustomModelSetting,
  type ModelCapabilities,
} from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { DroidSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { DROID_CORE_MODEL_GROUP } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";

import {
  type DroidCustomModelRoute,
  droidModelPrivateByDefault,
  readDroidCustomModelRoutes,
} from "./factorySettings.ts";
import { makeDroidRpcRuntime } from "./rpc.ts";
import { droidReasoningEfforts } from "./sessionSettings.ts";

export const DROID_PRESENTATION = {
  displayName: "Droid",
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  reportsContextWindow: true,
  supportsConversationRollback: true,
} as const;

const VERSION_PROBE_TIMEOUT_MS = 4_000;
// Droid answers list_models only after its startup, which waits on Factory's backend and has taken 40 s.
export const DROID_DISCOVERY_TIMEOUT_MS = 120_000;

const DROID_DEFAULT_MODEL_SLUG = DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("droid")];
/** The option id the adapter reads when it opens a session. */
const REASONING_EFFORT_OPTION_ID = "reasoningEffort";

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

/** Group labels Droid's own model picker uses for each `modelProvider`. */
const MODEL_PROVIDER_LABELS = new Map([
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["google", "Google"],
  ["factory", DROID_CORE_MODEL_GROUP],
  ["xai", "xAI"],
]);

type ListedModel = { readonly [key: string]: unknown };

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/**
 * The hub a custom model is sent to. Droid lists a custom model under the upstream id and provider
 * its settings entry names, so that entry supplies the hub only when exactly one hub origin matches.
 */
function customModelRoute(
  entry: ListedModel,
  routes: ReadonlyArray<DroidCustomModelRoute>,
): DroidCustomModelRoute | undefined {
  if (
    entry.isCustom !== true ||
    !Predicate.isString(entry.upstreamModelId) ||
    !Predicate.isString(entry.modelProvider)
  ) {
    return undefined;
  }
  const matches = routes.filter(
    (route) => route.model === entry.upstreamModelId && route.provider === entry.modelProvider,
  );
  return new Set(matches.map((route) => route.endpoint)).size === 1 ? matches[0] : undefined;
}

function modelGroup(entry: ListedModel): string | undefined {
  // The router spans every provider, so it belongs to no group.
  if (entry.kind === "router" || !Predicate.isString(entry.modelProvider)) return undefined;
  const provider = entry.modelProvider.trim();
  if (provider === "") return undefined;
  return MODEL_PROVIDER_LABELS.get(provider.toLowerCase()) ?? capitalize(provider);
}

/**
 * The credit multiplier and promo Droid shows beside each model, e.g. `0.272x, 50% off`.
 * The router bills at whichever model it routes to, so its listed multiplier is skipped.
 */
function pricingLabel(entry: ListedModel): string | undefined {
  const parts: Array<string> = [];
  const multiplier = entry.tokenMultiplier;
  if (
    entry.kind !== "router" &&
    Predicate.isNumber(multiplier) &&
    Number.isFinite(multiplier) &&
    multiplier >= 0
  ) {
    // Four significant digits drop float noise such as 0.30000000000000004.
    parts.push(`${Number(multiplier.toPrecision(4))}x`);
  }
  if (Predicate.isString(entry.promoLabel) && entry.promoLabel.trim() !== "") {
    parts.push(entry.promoLabel.trim());
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function reasoningCapabilities(entry: ListedModel): ModelCapabilities {
  const { efforts, defaultEffort } = droidReasoningEfforts(entry);
  if (efforts.length === 0) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: REASONING_EFFORT_OPTION_ID,
        label: "Reasoning",
        options: efforts.map((effort) => ({
          value: effort,
          label: capitalize(effort),
          isDefault: effort === defaultEffort,
        })),
      }),
    ],
  });
}

/**
 * Maps a `droid.list_models` result into provider models. Ids pass through unchanged,
 * deprecated and disabled entries drop out, names carry Droid's credit multiplier and promo,
 * and each model's provider becomes its `subProvider` group. One unreadable entry is skipped
 * without losing the rest; a body that is not a model list maps to no models.
 */
export function buildDroidModelsFromListModels(
  result: unknown,
  routes: ReadonlyArray<DroidCustomModelRoute> = [],
): ReadonlyArray<ServerProviderModel> {
  const entries: ReadonlyArray<unknown> =
    Predicate.isObject(result) && Array.isArray(result.models) ? result.models : [];
  const seen = new Set<string>();
  return entries.flatMap((entry): Array<ServerProviderModel> => {
    if (!Predicate.isObject(entry) || !Predicate.isString(entry.id)) return [];
    const slug = entry.id;
    if (slug.trim() === "" || seen.has(slug)) return [];
    if (entry.deprecated === true || entry.disabled === true) return [];
    seen.add(slug);
    const displayName = (Predicate.isString(entry.displayName) && entry.displayName.trim()) || slug;
    const pricing = pricingLabel(entry);
    const subProvider = modelGroup(entry);
    const route = customModelRoute(entry, routes);
    return [
      {
        slug,
        name: pricing ? `${displayName} (${pricing})` : displayName,
        ...(subProvider ? { subProvider } : {}),
        isCustom: false,
        ...(slug === DROID_DEFAULT_MODEL_SLUG ? { isDefault: true } : {}),
        capabilities: reasoningCapabilities(entry),
        ...(route ? { endpoint: route.endpoint, routeModelId: route.model } : {}),
        ...(entry.isCustom === true
          ? {
              byok: true,
              privateByDefault: droidModelPrivateByDefault(routes, slug),
            }
          : {}),
      },
    ];
  });
}

function droidModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(discovered, customModels ?? [], EMPTY_CAPABILITIES);
}

export const definedDroidEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

/**
 * The cwd is a fresh temp directory so no workspace MCP servers or hooks start; the runtime adds
 * the hooks-off settings. Only `droid.list_models` goes over the wire and closing the scope ends
 * the child, since `droid.close_session` needs a session. Never fails: an error, a malformed or
 * empty result, or a timeout comes back as a short reason that is safe to log.
 */
const discoverDroidModels = Effect.fn("DroidProviderStatus.discoverDroidModels")(
  function* (droidSettings: DroidSettings, environment: NodeJS.ProcessEnv) {
    const fileSystem = yield* FileSystem.FileSystem;
    const neutralCwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-droid-probe-cwd-" });
    const runtime = yield* makeDroidRpcRuntime({
      binaryPath: droidSettings.binaryPath || "droid",
      cwd: neutralCwd,
      env: definedDroidEnvironment(environment),
    });
    // The process's first request waits out its startup, past the default request timeout.
    const listed = yield* runtime.request(
      "droid.list_models",
      {},
      { timeout: DROID_DISCOVERY_TIMEOUT_MS },
    );
    const routes = yield* readDroidCustomModelRoutes(environment);
    return buildDroidModelsFromListModels(listed, routes);
  },
  Effect.scoped,
  Effect.timeoutOption(DROID_DISCOVERY_TIMEOUT_MS),
  Effect.map(
    Option.match({
      onNone: (): Result.Result<ReadonlyArray<ServerProviderModel>, string> =>
        Result.fail("timed out"),
      onSome: (models) =>
        models.length === 0 ? Result.fail("returned no models") : Result.succeed(models),
    }),
  ),
  Effect.catchCause((cause) => Effect.succeed(Result.fail(causeErrorTag(cause)))),
);

/**
 * Best-effort credential hint. It looks at two things only: whether `FACTORY_API_KEY` is
 * non-blank, and whether a listing of `~/.factory` has an entry named `auth*`. It lists
 * `~/.factory` and never opens a file there. Custom model routes are read from `settings.json`
 * by `readDroidCustomModelRoutes` in `factorySettings.ts`.
 */
export const detectDroidAuthHint = Effect.fn("detectDroidAuthHint")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<"api-key" | "auth-file" | undefined, never, FileSystem.FileSystem | Path.Path> {
  if (environment["FACTORY_API_KEY"]?.trim()) return "api-key";
  const home = environment["HOME"]?.trim() || environment["USERPROFILE"]?.trim();
  if (!home) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fileSystem.readDirectory(path.join(home, ".factory")).pipe(Effect.result);
  if (Result.isFailure(entries)) return undefined;
  return entries.success.some((name) => name.startsWith("auth")) ? "auth-file" : undefined;
});

const authHintMessage = (hint: "api-key" | "auth-file" | undefined): string =>
  hint === "api-key"
    ? " FACTORY_API_KEY is set."
    : hint === "auth-file"
      ? " Droid credentials found under ~/.factory."
      : " Set FACTORY_API_KEY or run `droid` once to sign in.";

const runDroidVersionCommand = Effect.fn("DroidProviderStatus.runDroidVersionCommand")(function* (
  droidSettings: DroidSettings,
  environment: NodeJS.ProcessEnv,
) {
  const command = droidSettings.binaryPath || "droid";
  const spawnCommand = yield* resolveSpawnCommand(command, ["--version"], {
    env: environment,
  });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

const unknownAuth = { status: "unknown" } as const;

/**
 * `droid --version` and model discovery cannot see a rejected login, so a turn that ends
 * `model_authentication_failed` is the only evidence. The status stays usable: the picker keeps
 * Droid and the next completed turn clears this.
 */
export const withDroidAuthFailure = (draft: ServerProviderDraft): ServerProviderDraft =>
  !draft.enabled || !draft.installed || draft.status === "error"
    ? draft
    : {
        ...draft,
        auth: { status: "unauthenticated" },
        message:
          "Droid could not authenticate its last turn. Set FACTORY_API_KEY or run `droid` once to sign in.",
      };

export const buildInitialDroidProviderSnapshot = Effect.fn(
  "DroidProviderStatus.buildInitialDroidProviderSnapshot",
)(function* (droidSettings: DroidSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = droidModelsFromSettings(droidSettings.customModels);
  if (!droidSettings.enabled) {
    return buildServerProvider({
      presentation: DROID_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: unknownAuth,
        message: "Droid is disabled in T3 Code settings.",
      },
    });
  }
  return buildServerProvider({
    presentation: DROID_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: unknownAuth,
      message: "Checking Droid CLI availability...",
    },
  });
});

export const checkDroidProviderStatus = Effect.fn("checkDroidProviderStatus")(function* (
  droidSettings: DroidSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = droidModelsFromSettings(droidSettings.customModels);
  const build = (
    probe: Parameters<typeof buildServerProvider>[0]["probe"],
    models: ReadonlyArray<ServerProviderModel> = fallbackModels,
  ) =>
    buildServerProvider({
      presentation: DROID_PRESENTATION,
      enabled: droidSettings.enabled,
      checkedAt,
      models,
      probe,
    });

  if (!droidSettings.enabled) {
    return build({
      installed: false,
      version: null,
      status: "warning",
      auth: unknownAuth,
      message: "Droid is disabled in T3 Code settings.",
    });
  }

  const versionResult = yield* runDroidVersionCommand(droidSettings, environment).pipe(
    Effect.timeoutOption(VERSION_PROBE_TIMEOUT_MS),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Droid CLI health check failed.", { errorTag: error._tag });
    return build({
      installed: !isCommandMissingCause(error),
      version: null,
      status: "error",
      auth: unknownAuth,
      message: isCommandMissingCause(error)
        ? "Droid CLI (`droid`) is not installed or not on PATH."
        : "Failed to execute Droid CLI health check.",
    });
  }

  if (Option.isNone(versionResult.success)) {
    return build({
      installed: true,
      version: null,
      status: "error",
      auth: unknownAuth,
      message: "Droid CLI is installed but timed out while running `droid --version`.",
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseGenericCliVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
  if (versionOutput.code !== 0) {
    return build({
      installed: true,
      version,
      status: "error",
      auth: unknownAuth,
      message: "Droid CLI is installed but failed to run.",
    });
  }

  if (version === null) {
    return build({
      installed: true,
      version: null,
      status: "error",
      auth: unknownAuth,
      message: "T3 Code could not determine the Droid version.",
    });
  }

  // A failed discovery degrades the model picker; it must not make chats fail, so it is a
  // warning and the registry keeps the last known list.
  const discovered = yield* discoverDroidModels(droidSettings, environment);
  if (Result.isFailure(discovered)) {
    yield* Effect.logWarning("Droid model discovery failed.", { reason: discovered.failure });
  }
  const authSuffix = authHintMessage(yield* detectDroidAuthHint(environment));
  return Result.isSuccess(discovered)
    ? build(
        {
          installed: true,
          version,
          status: "ready",
          auth: unknownAuth,
          message: `Droid CLI is ready.${authSuffix}`,
        },
        droidModelsFromSettings(droidSettings.customModels, discovered.success),
      )
    : build({
        installed: true,
        version,
        status: "warning",
        auth: unknownAuth,
        message: `Droid CLI is installed but model discovery failed or timed out. The model list may be incomplete.${authSuffix}`,
      });
});

export const enrichDroidSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> =>
  enrichProviderSnapshotWithVersionAdvisory(input.snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => input.publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Droid version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
