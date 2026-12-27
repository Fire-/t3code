import { isLanOrLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";

/** A custom model's upstream id and provider in Droid's settings, with the hub origin it is sent to. */
export interface DroidCustomModelRoute {
  /** Absent when settings give neither an id nor a display name to derive one from. */
  readonly id?: string;
  readonly model: string;
  readonly provider: string;
  readonly endpoint: string;
}

/** The origin of an http(s) base URL, such as `http://127.0.0.1:8317` for `http://127.0.0.1:8317/v1`. */
function endpointOrigin(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Projects Droid's `customModels` to the fields usage needs. Every other field is dropped here,
 * credentials included, so none of them can reach a snapshot. Undefined when the text is not JSON.
 */
export function parseDroidCustomModelRoutes(
  text: string,
): ReadonlyArray<DroidCustomModelRoute> | undefined {
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Predicate.isObject(settings)) return undefined;
  const customModels: ReadonlyArray<unknown> = Array.isArray(settings.customModels)
    ? settings.customModels
    : [];
  return customModels.flatMap((entry, index): Array<DroidCustomModelRoute> => {
    if (
      !Predicate.isObject(entry) ||
      !Predicate.isString(entry.model) ||
      !Predicate.isString(entry.provider) ||
      !Predicate.isString(entry.baseUrl)
    ) {
      return [];
    }
    const endpoint = endpointOrigin(entry.baseUrl);
    if (endpoint === undefined) return [];
    const id = customModelId(entry, index);
    return [
      {
        ...(id === undefined ? {} : { id }),
        model: entry.model,
        provider: entry.provider,
        endpoint,
      },
    ];
  });
}

/**
 * Droid's provider for OpenAI-compatible servers such as a local model server. An anthropic or
 * openai entry on loopback is usually a proxy to the cloud, so only this provider defaults to Private.
 */
const LOCAL_MODEL_SERVER_PROVIDER = "generic-chat-completion-api";

/**
 * Private by default: a local model server on this machine or the LAN serves the custom model
 * Droid selects by `modelId`. Settings and the adapter both decide through this.
 */
export const droidModelPrivateByDefault = (
  routes: ReadonlyArray<DroidCustomModelRoute>,
  modelId: string,
): boolean => {
  const route = routes.find((candidate) => candidate.id === modelId);
  return (
    route !== undefined &&
    route.provider === LOCAL_MODEL_SERVER_PROVIDER &&
    isLanOrLoopbackHost(new URL(route.endpoint).hostname)
  );
};

/**
 * The id Droid selects a custom model by: its own `id`, or else one Droid derives from the
 * display name and the entry's position, such as `custom:Inkling-2-Mini-(local)-0`.
 */
function customModelId(entry: { readonly [key: string]: unknown }, index: number) {
  if (Predicate.isString(entry.id) && entry.id.trim() !== "") return entry.id;
  if (!Predicate.isString(entry.displayName) || entry.displayName.trim() === "") return undefined;
  return `custom:${entry.displayName.trim().replace(/\s+/g, "-")}-${index}`;
}

/**
 * Reads the custom model routes from the Droid home's settings.json. A missing, unreadable, or
 * malformed file gives no routes, so discovery still succeeds and custom models stay unrouted.
 * This is the only file under ~/.factory that the probe opens.
 */
export const readDroidCustomModelRoutes = Effect.fn("readDroidCustomModelRoutes")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const home = environment["HOME"]?.trim() || environment["USERPROFILE"]?.trim();
  if (!home) return [];
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem
    .readFileString(path.join(home, ".factory", "settings.json"))
    .pipe(Effect.result);
  if (Result.isFailure(text)) return [];
  return parseDroidCustomModelRoutes(text.success) ?? [];
});
