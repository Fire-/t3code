import { isModelPrivate } from "@t3tools/contracts/model";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Predicate from "effect/Predicate";

export type PrivateModels = Readonly<Record<string, boolean>>;

/** A provider instance's saved Private choices, by model slug. */
export function readPrivateModels(config: unknown): PrivateModels {
  if (!Predicate.isObject(config) || !Predicate.isObject(config.privateModels)) return {};
  return Object.fromEntries(
    Object.entries(config.privateModels).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
}

/**
 * Switch choices the saved config does not show yet, so a switch keeps its new position until the
 * save echoes. The same map while none has settled.
 */
export function unsavedPrivateChoices(pending: PrivateModels, saved: PrivateModels): PrivateModels {
  const left = Object.entries(pending).filter(([slug, value]) => saved[slug] !== value);
  return left.length === Object.keys(pending).length ? pending : Object.fromEntries(left);
}

/** Drops one pending choice, as when its save failed. */
export const withoutPrivateChoice = (choices: PrivateModels, slug: string): PrivateModels =>
  Object.fromEntries(Object.entries(choices).filter(([key]) => key !== slug));

/** Saves every choice, one equal to the default included: a saved choice always wins. */
export function withPrivateModels(
  instance: ProviderInstanceConfig,
  privateModels: PrivateModels,
): ProviderInstanceConfig {
  const { config } = instance;
  return { ...instance, config: { ...(Predicate.isObject(config) ? config : {}), privateModels } };
}

/** Only a model whose provider can run it privately carries a default, and offers the switch. */
export const offersPrivateSwitch = (model: Pick<ServerProviderModel, "privateByDefault">) =>
  model.privateByDefault !== undefined;

export const modelRunsPrivate = (
  model: Pick<ServerProviderModel, "slug" | "privateByDefault">,
  privateModels: PrivateModels,
) =>
  offersPrivateSwitch(model) && isModelPrivate(privateModels, model.slug, model.privateByDefault);

/**
 * Whether the composer marks its model Private: the thread already runs private on that instance,
 * or the chosen model is private itself. Another provider's model never inherits the mark.
 */
export function composerRunsPrivate(input: {
  readonly threadPrivateInstanceId: ProviderInstanceId | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly model: Pick<ServerProviderModel, "slug" | "privateByDefault"> | undefined;
  readonly privateModels: PrivateModels;
}): boolean {
  return (
    input.threadPrivateInstanceId === input.instanceId ||
    (input.model !== undefined && modelRunsPrivate(input.model, input.privateModels))
  );
}

/** composerRunsPrivate for a model selection, looked up in its environment's providers and settings. */
export function selectionRunsPrivate(input: {
  readonly threadPrivateInstanceId: ProviderInstanceId | undefined;
  readonly selection:
    | { readonly instanceId: ProviderInstanceId; readonly model: string }
    | null
    | undefined;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">> | undefined;
  readonly settings: Pick<ServerSettings, "providerInstances"> | null | undefined;
}): boolean {
  const { selection } = input;
  if (!selection) return false;
  return composerRunsPrivate({
    threadPrivateInstanceId: input.threadPrivateInstanceId,
    instanceId: selection.instanceId,
    model: input.providers
      ?.find((provider) => provider.instanceId === selection.instanceId)
      ?.models.find((model) => model.slug === selection.model),
    privateModels: readPrivateModels(
      input.settings?.providerInstances[selection.instanceId]?.config,
    ),
  });
}
