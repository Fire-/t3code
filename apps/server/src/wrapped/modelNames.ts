import type { ServerProvider } from "@t3tools/contracts/server";
import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import { EVERYONE } from "@t3tools/shared/wrappedEveryone";
import {
  retiredVendorName,
  WRAPPED_VENDOR_NAMES,
  wrappedFamilyOf,
  wrappedMakerOf,
  wrappedModelName,
} from "@t3tools/shared/wrappedReport";

import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";
import { listsVendorModels, modelIdCandidates } from "../telemetry/ProviderDimensions.ts";

interface NamedModel {
  readonly slug: string;
  readonly name: string;
}

const byId = (
  models: ReadonlyArray<{
    slug: string;
    name: string;
    aliases?: ReadonlyArray<string> | undefined;
  }>,
): ReadonlyMap<string, NamedModel> =>
  new Map(
    models.flatMap(({ slug, name, aliases = [] }) =>
      [slug, ...aliases].map((id) => [id, { slug, name }] as const),
    ),
  );

const MANIFEST_MODELS = byId(
  Object.values(BUNDLED_MODEL_MANIFEST.providers ?? {}).flatMap((catalog) => catalog.models),
);

/** Drivers that run any lab's models and your own, so every model they ran is named. */
const NAMES_EVERY_MODEL: ReadonlySet<string> = new Set(["droid", "prime-agent"]);
/** Their router and default ids, which do not say what ran. */
const NOT_A_MODEL: ReadonlySet<string> = new Set(["auto", "default", "prime-agent"]);

const SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["deepseek", "DeepSeek"],
  ["glm", "GLM"],
  ["gpt", "GPT"],
  ["minimax", "MiniMax"],
  ["oss", "OSS"],
]);
/** How a copy of a model is served: its format, quantization or speculative decoder. */
const BUILD_TAG =
  /^(?:vl|mtp|gguf|mlx|awq|gptq|exl[23]|bf16|(?:mx)?fp\d+|int\d+|\d+bit|i?q\d\w*)$/iu;
/** A snapshot date, such as "20251101" or "1017". */
const DATE_TAG = /^(?:\d{8}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/u;

/**
 * One spelling for a model however a list writes it: "GLM-5.3-Flash (0.2x)" and
 * "DeepSeek V4.1 Flash 1017" drop the price, the date and the hyphens.
 */
const listedSpelling = (name: string) =>
  wrappedModelName(
    name
      .replace(/ \((?:[\d.]+x\b|[^)]*% off)[^)]*\)$/iu, "")
      .replace(/ \(local\)$/iu, "")
      .replace(/ (?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/u, "")
      .replace(/(?<!^GPT)-/gu, " ")
      .trim(),
  );

const spellWord = (word: string) => {
  if (word !== word.toLowerCase()) return word;
  const known = SPELLINGS.get(word);
  if (known !== undefined) return known;
  // Sizes such as "35b" and "a3b" are written in capitals.
  return /^(?:\d+(?:\.\d+)?[bkm]|[ae]\d+b)$/u.test(word)
    ? word.toUpperCase()
    : word.charAt(0).toUpperCase() + word.slice(1);
};

/** A readable name for a model no list names: "mistral/zai-glm-5-3" is "GLM 5.3". */
function nameFromId(id: string): string {
  const custom = id.startsWith("custom:");
  let base = id.replace(/^custom:/u, "");
  base = base.slice(base.lastIndexOf("/") + 1);
  // Droid can make a custom id from a display name and a position: "custom:Inkling-2-Mini-(local)-0".
  if (custom && /[A-Z(]/u.test(base)) base = base.replace(/-\d+$/u, "");
  const tags = base
    .replace(/\(local\)/giu, "")
    .split(/[-:\s]+/u)
    .filter((tag, index) => tag && !BUILD_TAG.test(tag) && !(index > 0 && DATE_TAG.test(tag)));
  if (tags[0] === "zai" && tags.length > 1) tags.shift();
  const words: string[] = [];
  for (const tag of tags) {
    const last = words.at(-1);
    // Ids write "5.3" as "5-3".
    if (last && /^v?\d{1,2}$/iu.test(last) && /^\d{1,2}$/u.test(tag)) {
      words[words.length - 1] = `${last}.${tag}`;
    } else {
      words.push(tag);
    }
  }
  return wrappedModelName(words.map(spellWord).join(" ").replace(/^GPT /u, "GPT-"));
}

/**
 * Names a stored model id from the user's own aliases or the manifest. A model only its vendor
 * lists, or a retired driver ran, goes by the provider's name, and any other id has none: people
 * share Wrapped, and it can be private or unreleased. Droid and Prime are the exception: their
 * models go by their listed name, or else one made from the id.
 */
export function makeModelResolver(
  aliases: ReadonlyMap<string, string>,
  providers: ReadonlyArray<ServerProvider>,
): {
  readonly name: (id: string, ranBy?: string | null) => NamedModel | null;
  readonly family: (ranBy: string | null, model: string) => WrappedFamily;
  readonly maker: (ranBy: string | null, model: string) => WrappedFamily;
  /** The driver behind a provider instance, which runs store. */
  readonly driver: (ranBy: string | null) => string;
} {
  const listed = byId(
    providers.filter(listsVendorModels).flatMap(({ driver, models }) => {
      const vendor = WRAPPED_VENDOR_NAMES[driver];
      return models.flatMap((model) => {
        if (model.isCustom) return [];
        // The manifest has these labs' public models. A sign-in can also list early-access ones.
        if (model.slug in EVERYONE.launched) return [model];
        return vendor === undefined ? [] : [{ ...model, name: vendor }];
      });
    }),
  );
  const ownLists = providers
    .filter(({ driver }) => NAMES_EVERY_MODEL.has(driver))
    .map(({ instanceId, driver, models }) => ({
      instanceId: instanceId as string,
      driver: driver as string,
      // A list repeats the id for a model it has no name for.
      models: byId(models.filter((model) => model.name !== model.slug)),
    }));
  // Runs store the provider instance, which has another name than its driver when the user added it.
  const drivers = new Map<string, string>(
    providers.map(({ instanceId, driver }) => [instanceId, driver]),
  );
  const resolved = new Map<string, NamedModel | null>();
  const resolve = (id: string) => {
    const known = resolved.get(id);
    if (known !== undefined) return known;
    const candidates = modelIdCandidates(aliases.get(id) ?? id);
    const found =
      candidates.map((candidate) => MANIFEST_MODELS.get(candidate)).find(Boolean) ??
      candidates.map((candidate) => listed.get(candidate)).find(Boolean);
    const model = found ? { slug: found.slug, name: wrappedModelName(found.name) } : null;
    resolved.set(id, model);
    return model;
  };
  const resolveOwn = (id: string, ranBy: string, driver: string): NamedModel | null => {
    const target = aliases.get(id) ?? id;
    if (NOT_A_MODEL.has(target)) return null;
    const manifest = modelIdCandidates(target)
      .map((candidate) => MANIFEST_MODELS.get(candidate))
      .find(Boolean);
    if (manifest) return { slug: manifest.slug, name: wrappedModelName(manifest.name) };
    const list =
      ownLists.find((own) => own.instanceId === ranBy && own.models.has(target)) ??
      ownLists.find((own) => own.driver === driver && own.models.has(target));
    const listedName = list?.models.get(target)?.name;
    const name = listedName === undefined ? nameFromId(target) : listedSpelling(listedName);
    return name ? { slug: target, name } : null;
  };
  return {
    name: (id, ranBy) => {
      const driver = ranBy ? (drivers.get(ranBy) ?? ranBy) : null;
      if (ranBy && driver && NAMES_EVERY_MODEL.has(driver)) return resolveOwn(id, ranBy, driver);
      const model = resolve(id);
      if (model || !driver) return model;
      const name = retiredVendorName(driver);
      // The slug picks the logo, and a custom id can hold another lab's name.
      return name === undefined ? null : { slug: driver, name };
    },
    family: (ranBy, model) => {
      const driver = ranBy === null ? null : drivers.get(ranBy);
      return wrappedFamilyOf(driver && NAMES_EVERY_MODEL.has(driver) ? driver : ranBy, model);
    },
    maker: (ranBy, model) =>
      wrappedMakerOf(ranBy === null ? null : (drivers.get(ranBy) ?? ranBy), model),
    driver: (ranBy) => (ranBy === null ? "other" : (drivers.get(ranBy) ?? ranBy)),
  };
}
