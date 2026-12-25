import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitsReport,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { UsageWatchScope } from "@t3tools/contracts/threadUsageWatch";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";

import {
  collectProviderUsageLimits,
  exhaustedUsageWindow,
  instanceHubs,
  limitAccountIdentities,
  limitsNotice,
} from "./usageLimits.ts";

type ReportAccount = UsageLimitsReport["accounts"][number];

export interface AgentLimitAccount {
  /** Stays the same whichever login of an account is there or was read last. Holds no e-mail. */
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly label: string;
  readonly plan: string | undefined;
  readonly checkedAt: string;
  readonly windows: ReadonlyArray<{
    readonly window: ServerProviderUsageWindow;
    /** Spending it can stop the thread's model. */
    readonly limitsThread: boolean;
  }>;
  readonly resetCredits: number | undefined;
  /** The models a hub routes to this account. */
  readonly models: ReadonlyArray<string> | undefined;
  /** The thread's model spends it: its instance's own account, or those a hub routes the model to. */
  readonly current: boolean;
  /** Why there are no windows. */
  readonly notice: string | null;
}

export interface ModelHeadroom {
  readonly instanceId: ProviderInstanceId;
  readonly models: ReadonlyArray<string>;
  readonly account: string;
  readonly window: ServerProviderUsageWindow;
}

interface LimitReadings {
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}

/** Whether a model stops once these windows are spent, by the rules that call it exhausted. */
const stopsModel =
  (provider: ServerProvider, windows: readonly ServerProviderUsageWindow[], model: string) =>
  (spent: readonly ServerProviderUsageWindow[]) =>
    exhaustedUsageWindow(
      {
        ...provider,
        usageLimits: {
          checkedAt: "",
          windows: windows.map((window) => {
            const { resetsAt: _resetsAt, ...rest } = window;
            return { ...rest, usedPercent: spent.includes(window) ? 100 : 0 };
          }),
        },
      },
      0,
      model,
    ) !== undefined;

/**
 * The windows that can stop a model. Some models stop only once two pools are spent, so a window
 * also counts when it does so together with one other.
 */
function windowsLimitingModel(
  provider: ServerProvider,
  windows: readonly ServerProviderUsageWindow[],
  model: string,
): readonly ServerProviderUsageWindow[] {
  const stops = stopsModel(provider, windows, model);
  const alone = new Set(windows.filter((window) => stops([window])));
  return windows.filter(
    (window) =>
      alone.has(window) ||
      windows.some((other) => other !== window && !alone.has(other) && stops([window, other])),
  );
}

/** The window that stops a model first if all fill evenly. With a second pool left, one in that pool. */
function bindingWindow(
  provider: ServerProvider,
  windows: readonly ServerProviderUsageWindow[],
  model: string,
): ServerProviderUsageWindow | undefined {
  const stops = stopsModel(provider, windows, model);
  const fullestFirst = [...windows].sort((left, right) => right.usedPercent - left.usedPercent);
  return fullestFirst.find((_, index) => stops(fullestFirst.slice(0, index + 1)));
}

const accountKey = (identity: string) =>
  bytesToHex(sha256(new TextEncoder().encode(identity)).slice(0, 12));

const withoutEmails = (text: string) =>
  text
    .replace(/[^\s[\]()<>·]+@[^\s[\]()<>·]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

function accountLabel(
  account: Pick<ReportAccount, "driver" | "instanceId" | "displayName">,
  sourceLabel: string | undefined,
): string {
  const driver = PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
  if (account.instanceId === undefined) {
    const source = withoutEmails(sourceLabel ?? "");
    return source === "" ? driver : `${driver} via ${source}`;
  }
  const name = withoutEmails(account.displayName ?? "") || driver;
  return String(account.instanceId) === String(account.driver)
    ? name
    : `${name} [${account.instanceId}]`;
}

/** Whether an instance spends an account its usage report lists, which can be another login's. */
function spendsAccount(
  { providers, sources }: Pick<LimitReadings, "providers" | "sources">,
  provider: ServerProvider,
) {
  const hubbed = instanceHubs(provider, sources).length > 0;
  const identityOf = limitAccountIdentities(providers, sources);
  const own = identityOf(provider.instanceId);
  // A report lists another provider's account only when a hub routes the model to it.
  return (account: Pick<ReportAccount, "id" | "driver">) =>
    hubbed || account.driver !== provider.driver || identityOf(account.id) === own;
}

/** The rules an account's windows stop a model by: a hub account keeps those of its own provider. */
const accountOwner = (
  providers: readonly ServerProvider[],
  account: Pick<ReportAccount, "instanceId" | "driver">,
  selected: ServerProvider,
): ServerProvider =>
  providers.find((provider) => provider.instanceId === account.instanceId) ?? {
    ...selected,
    driver: account.driver,
  };

/** Whether the last readings leave the model no account to run on. An unread account may still work. */
export function isModelSpent(
  input: LimitReadings & { readonly instanceId: ProviderInstanceId; readonly model: string },
): boolean {
  const { providers, sources, now, model } = input;
  const selected = providers.find((provider) => provider.instanceId === input.instanceId);
  if (selected === undefined) return false;
  const report = collectProviderUsageLimits(input.instanceId, providers, sources, now, model);
  const accounts = (report?.accounts ?? []).filter(spendsAccount(input, selected));
  return (
    accounts.length > 0 &&
    accounts.every(
      (account) =>
        limitsNotice(account.limits) === null &&
        exhaustedUsageWindow(
          { ...accountOwner(providers, account, selected), usageLimits: account.limits },
          now,
          model,
        ) !== undefined,
    )
  );
}

/** Every readable account once, those the thread's model spends first. */
export function collectAgentUsageLimits(
  input: LimitReadings & { readonly instanceId: ProviderInstanceId; readonly model: string },
): readonly AgentLimitAccount[] {
  const { providers, sources, now } = input;
  const reportOf = (instanceId: ProviderInstanceId, model: string | null) =>
    collectProviderUsageLimits(instanceId, providers, sources, now, model)?.accounts ?? [];
  const identityOf = limitAccountIdentities(providers, sources);
  const hubAccounts = sources.flatMap((source) =>
    source.accounts.map((account) => ({
      id: `${source.id}:${account.id}`,
      driver: account.driver,
      plan: account.plan,
      limits: account.usageLimits,
      models: account.models,
      sourceLabel: source.label,
    })),
  );
  const hubById = new Map(hubAccounts.map((account) => [account.id, account]));
  const selected = providers.find((provider) => provider.instanceId === input.instanceId);
  const meter = reportOf(input.instanceId, input.model);
  // The meter also shows the other logins of a direct login's provider.
  const current = selected === undefined ? [] : meter.filter(spendsAccount(input, selected));
  const candidates: ReadonlyArray<
    Pick<ReportAccount, "id" | "driver" | "limits" | "instanceId" | "displayName"> & {
      readonly plan?: string | undefined;
    }
  > = [
    ...current,
    ...meter,
    ...providers
      .filter((provider) => provider.enabled)
      .flatMap((provider) => reportOf(provider.instanceId, null)),
    ...hubAccounts,
  ];
  const currentIdentities = new Set(current.map((account) => identityOf(account.id)));
  const meterIdentities = new Set(meter.map((account) => identityOf(account.id)));
  const accounts = new Map<string, AgentLimitAccount>();
  const labels = new Map<string, number>();
  for (const account of candidates) {
    const identity = identityOf(account.id);
    if (accounts.has(identity)) continue;
    const isCurrent = currentIdentities.has(identity);
    const notice = limitsNotice(account.limits);
    if (notice !== null && !meterIdentities.has(identity)) continue;
    const owner = selected && accountOwner(providers, account, selected);
    const limiting = new Set(
      isCurrent && owner !== undefined
        ? windowsLimitingModel(owner, account.limits.windows, input.model)
        : [],
    );
    const label = accountLabel(account, hubById.get(account.id)?.sourceLabel);
    const seen = (labels.get(label) ?? 0) + 1;
    labels.set(label, seen);
    accounts.set(identity, {
      key: accountKey(identity),
      driver: account.driver,
      label: seen === 1 ? label : `${label} #${seen}`,
      plan: account.plan === undefined ? undefined : withoutEmails(account.plan) || undefined,
      checkedAt: account.limits.checkedAt,
      windows:
        notice === null
          ? account.limits.windows.map((window) => ({ window, limitsThread: limiting.has(window) }))
          : [],
      resetCredits: account.limits.resetCredits?.availableCount,
      models: hubAccounts.find((hub) => identityOf(hub.id) === identity && hub.models !== undefined)
        ?.models,
      current: isCurrent,
      notice: notice === null ? null : withoutEmails(notice),
    });
  }
  return [...accounts.values()];
}

/**
 * Models to switch to, each with the window that stops it first, least used first. A pool of
 * accounts counts as its freest one. Models that share that window share an entry.
 */
export function collectModelHeadroom(
  input: LimitReadings & {
    /** The models the user lets agents pick on an instance. */
    readonly modelsOf: (provider: ServerProvider) => ReadonlyArray<string>;
    readonly exclude: { readonly instanceId: ProviderInstanceId; readonly model: string };
  },
): readonly ModelHeadroom[] {
  const { providers, sources, now, exclude } = input;
  const identityOf = limitAccountIdentities(providers, sources);
  const sourceLabels = new Map<string, string>(
    sources.flatMap((source) =>
      source.accounts.map((account) => [`${source.id}:${account.id}`, source.label] as const),
    ),
  );
  const entries = new Map<string, ModelHeadroom & { readonly models: string[] }>();
  for (const provider of providers) {
    if (!provider.enabled || !provider.installed || !isProviderAvailable(provider)) continue;
    if (provider.auth.status === "unauthenticated") continue;
    const spends = spendsAccount(input, provider);
    for (const model of input.modelsOf(provider)) {
      if (provider.instanceId === exclude.instanceId && model === exclude.model) continue;
      const report = collectProviderUsageLimits(
        provider.instanceId,
        providers,
        sources,
        now,
        model,
      );
      let freest:
        | { readonly account: ReportAccount; readonly window: ServerProviderUsageWindow }
        | undefined;
      for (const account of report?.accounts ?? []) {
        if (limitsNotice(account.limits) !== null || !spends(account)) continue;
        const owner = accountOwner(providers, account, provider);
        const window = bindingWindow(owner, account.limits.windows, model);
        if (window === undefined || window.usedPercent >= 100) continue;
        if (freest === undefined || window.usedPercent < freest.window.usedPercent) {
          freest = { account, window };
        }
      }
      if (freest === undefined) continue;
      const key = `${provider.instanceId} ${identityOf(freest.account.id)} ${freest.window.id}`;
      const entry = entries.get(key);
      if (entry) entry.models.push(model);
      else {
        entries.set(key, {
          instanceId: provider.instanceId,
          models: [model],
          account: accountLabel(freest.account, sourceLabels.get(freest.account.id)),
          window: freest.window,
        });
      }
    }
  }
  return [...entries.values()].sort(
    (left, right) => left.window.usedPercent - right.window.usedPercent,
  );
}

/** The providers and hubs a watch needs read. */
export interface WatchedLimitSources {
  readonly instanceIds: ReadonlySet<ProviderInstanceId>;
  readonly sourceIds: ReadonlySet<UsageLimitSourceId>;
}

export function mergeWatchedLimitSources(
  needed: Iterable<WatchedLimitSources>,
): WatchedLimitSources {
  const all = [...needed];
  return {
    instanceIds: new Set(all.flatMap((sources) => [...sources.instanceIds])),
    sourceIds: new Set(all.flatMap((sources) => [...sources.sourceIds])),
  };
}

/** The readings of the accounts a thread's model spends, or of all accounts. */
function scopeLimitSources(
  input: LimitReadings & {
    readonly scope: UsageWatchScope;
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  },
): WatchedLimitSources {
  const { providers, now, instanceId, model } = input;
  // The meter never shows HTTP quota sources.
  const hubs = input.sources.filter((source) => source.kind === "cliproxy");
  if (input.scope === "all") {
    return {
      instanceIds: new Set(
        providers.filter((provider) => provider.enabled).map((provider) => provider.instanceId),
      ),
      sourceIds: new Set(hubs.map((source) => source.id)),
    };
  }
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  const shown = collectProviderUsageLimits(instanceId, providers, input.sources, now, model);
  const accounts =
    selected === undefined ? [] : (shown?.accounts ?? []).filter(spendsAccount(input, selected));
  // Nothing to show can mean a failed read, and a hub that failed lists no accounts to match.
  if (accounts.length === 0) {
    return {
      instanceIds: new Set([instanceId]),
      sourceIds: new Set(
        hubs.filter((source) => source.error !== undefined).map((source) => source.id),
      ),
    };
  }
  const ids = new Set(accounts.map((account) => account.id));
  return {
    instanceIds: new Set(
      accounts.flatMap((account) => (account.instanceId === undefined ? [] : [account.instanceId])),
    ),
    sourceIds: new Set(
      hubs
        .filter((source) =>
          source.accounts.some((account) => ids.has(`${source.id}:${account.id}`)),
        )
        .map((source) => source.id),
    ),
  };
}

/** Whether a watch names an account: by its key, or by its provider, which stands for all of its accounts. */
export const watchesAccount = (
  named: ReadonlyArray<string> | undefined,
  account: Pick<AgentLimitAccount, "key" | "driver">,
): boolean => named?.some((name) => name === account.key || name === account.driver) ?? false;

/** The readings of an account or provider a watch names. */
function namedLimitSources({ providers, sources }: LimitReadings, name: string) {
  const identityOf = limitAccountIdentities(providers, sources);
  const isNamed = (id: string, driver: ServerProvider["driver"]) =>
    watchesAccount([name], { key: accountKey(identityOf(id)), driver });
  const logins = providers.filter(
    (provider) => provider.enabled && isNamed(provider.instanceId, provider.driver),
  );
  const hubs = sources.filter((source) => source.kind === "cliproxy");
  const listing = hubs.filter((source) =>
    source.accounts.some((account) => isNamed(`${source.id}:${account.id}`, account.driver)),
  );
  const found = [...logins, ...listing.flatMap((source) => source.accounts)];
  const wholeProvider = found.some((entry) => entry.driver === name);
  // One login reads its account. A hub would read all of its other accounts too.
  const readByLogin =
    !wholeProvider &&
    logins.some(({ usageLimits }) => usageLimits && limitsNotice(usageLimits) === null);
  return {
    instanceIds: new Set(logins.map((provider) => provider.instanceId)),
    sourceIds: new Set(
      hubs
        .filter(
          (source) =>
            (!readByLogin && listing.includes(source)) ||
            // A hub that failed lists no accounts to match.
            (source.error !== undefined && (wholeProvider || found.length === 0)),
        )
        .map((source) => source.id),
    ),
  };
}

/** The readings behind the windows a watch can report on: its scope's, and those of accounts it names. */
export function watchedLimitSources(
  input: LimitReadings & {
    readonly scope: UsageWatchScope;
    readonly accounts?: ReadonlyArray<string> | undefined;
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  },
): WatchedLimitSources {
  return mergeWatchedLimitSources([
    scopeLimitSources(input),
    ...(input.accounts ?? []).map((name) => namedLimitSources(input, name)),
  ]);
}
