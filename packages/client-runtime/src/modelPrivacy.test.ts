import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  composerRunsPrivate,
  modelRunsPrivate,
  readPrivateModels,
  selectionRunsPrivate,
  unsavedPrivateChoices,
  withoutPrivateChoice,
  withPrivateModels,
} from "./modelPrivacy.ts";

const DROID = ProviderInstanceId.make("droid");
const CLAUDE = ProviderInstanceId.make("claudeAgent");
const local = { slug: "custom:Inkling-2-Mini-(local)-0", privateByDefault: true };
const hub = { slug: "custom:Opus-5.5-(hub)-1", privateByDefault: false };
const builtIn = { slug: "claude-opus-5-5" };

describe("modelPrivacy", () => {
  it("lets a saved choice win over the default either way", () => {
    expect(modelRunsPrivate(local, {})).toBe(true);
    expect(modelRunsPrivate(local, { [local.slug]: false })).toBe(false);
    expect(modelRunsPrivate(hub, { [hub.slug]: true })).toBe(true);
    expect(modelRunsPrivate(builtIn, { [builtIn.slug]: true })).toBe(false);
  });

  it("marks the composer only for the thread's private instance or a private model", () => {
    const base = { privateModels: {}, model: builtIn };
    expect(
      composerRunsPrivate({ ...base, threadPrivateInstanceId: DROID, instanceId: DROID }),
    ).toBe(true);
    expect(
      composerRunsPrivate({ ...base, threadPrivateInstanceId: DROID, instanceId: CLAUDE }),
    ).toBe(false);
    expect(
      composerRunsPrivate({
        ...base,
        model: local,
        threadPrivateInstanceId: undefined,
        instanceId: DROID,
      }),
    ).toBe(true);
  });

  it("finds a selection's model and saved choice in its environment", () => {
    const providers = [{ instanceId: DROID, models: [local as never, hub as never] }];
    const settings = {
      providerInstances: {
        [DROID]: { driver: "droid" as never, config: { privateModels: { [local.slug]: false } } },
      },
    };
    const pick = (model: string) => ({ instanceId: DROID, model });
    const base = { threadPrivateInstanceId: undefined, providers, settings };
    expect(selectionRunsPrivate({ ...base, selection: pick(local.slug) })).toBe(false);
    expect(selectionRunsPrivate({ ...base, selection: pick(hub.slug) })).toBe(false);
    expect(
      selectionRunsPrivate({ ...base, settings: undefined, selection: pick(local.slug) }),
    ).toBe(true);
    expect(selectionRunsPrivate({ ...base, selection: null })).toBe(false);
  });

  it("keeps a switch choice until the saved config shows it", () => {
    const pending = { a: true, b: false };
    expect(unsavedPrivateChoices(pending, {})).toBe(pending);
    expect(unsavedPrivateChoices(pending, { a: true, b: true })).toEqual({ b: false });
    expect(withoutPrivateChoice(pending, "a")).toEqual({ b: false });
  });

  it("reads only boolean choices and saves them beside the rest of the config", () => {
    expect(readPrivateModels({ privateModels: { a: true, b: "yes", c: false } })).toEqual({
      a: true,
      c: false,
    });
    expect(readPrivateModels(undefined)).toEqual({});
    expect(
      withPrivateModels({ driver: "droid" as never, config: { binaryPath: "droid" } }, { a: false })
        .config,
    ).toEqual({ binaryPath: "droid", privateModels: { a: false } });
  });
});
