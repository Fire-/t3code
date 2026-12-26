import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  droidUsagePool,
  hubRoutes,
  instanceHubs,
  isDroidCoreModel,
  isUnroutedCustomModel,
  modelRoute,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  // A model sent to a hub endpoint reads that hub's accounts only, never the instance's own limits.
  const route = modelRoute(provider, model);
  if (route)
    return endpointLimits(provider, route.routeModelId, providers, sources, route.endpoint, now);
  // A custom model with no route runs on the user's own key, so it shows no bar rather than Factory's.
  if (isUnroutedCustomModel(provider, model)) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const limits = modelLimits(provider, model, own);
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(limits) === null || hubs.length === 0) return { kind: "instance", limits };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits };
}

/** Droid Core windows meter only Droid Core models, so another model's card leaves them out. */
function modelLimits(
  provider: ServerProvider,
  model: string | null,
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  if (provider.driver !== "droid" || isDroidCoreModel(provider, model)) return limits;
  const windows = limits.windows.filter((window) => droidUsagePool(window) !== "core");
  return windows.length === limits.windows.length ? limits : { ...limits, windows };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function endpointLimits(
  provider: ServerProvider,
  routeModelId: string,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  endpoint: string,
  now: number,
): ThreadDetailsLimits | null {
  const hubs = sources.filter((source) => source.origin === endpoint);
  // No hub at the endpoint means no hub to read, so no bar.
  const [hub] = hubs;
  if (!hub) return null;
  // Two hubs at one origin cannot say which one serves the model.
  if (hubs.length > 1) return unavailableLimits(hub.checkedAt);
  if (hub.error !== undefined) return unavailableLimits(hub.checkedAt, hub.error);
  const pool = hubPool(provider.driver, routeModelId, providers, [hub], now);
  return pool ?? unavailableLimits(hub.checkedAt);
}

function unavailableLimits(checkedAt: string, message?: string): ThreadDetailsLimits {
  return {
    kind: "instance",
    limits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed", ...(message === undefined ? {} : { message }) },
    },
  };
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
