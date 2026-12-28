import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { isLocalTextGenerator } from "@t3tools/shared/serverSettings";
import { T, useGT } from "gt-react";

import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function MemoryModelRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment, target, targets } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["agentMemoryModelSelection"]);
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const picked = settings.agentMemoryModelSelection;
  const { providers, entries } = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: target?.projectId ?? null,
    selections: [picked, settings.textGenerationModelSelection],
  });
  const usable = entries.filter((entry) => entry.enabled && entry.isAvailable);
  const usableProviders = providers.filter((provider) =>
    usable.some((entry) => entry.instanceId === provider.instanceId),
  );
  // The server never swaps a picked model, so an unavailable one is shown as it is.
  const available =
    picked === null || usable.some((entry) => entry.instanceId === picked.instanceId);
  const followed = resolveAppModelSelectionState(settings, usableProviders);
  const active =
    picked === null
      ? followed
      : available
        ? resolveAppModelSelectionState(
            { ...settings, textGenerationModelSelection: picked },
            usableProviders,
          )
        : picked;
  const activeEntry = usable.find((entry) => entry.instanceId === active.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(
    "agentMemoryModelSelection",
    settings,
    entries,
  );
  const leavesMachine = targets.some(
    ({ settings: scoped }) =>
      scoped.agentMemory === "full" &&
      !isLocalTextGenerator(
        scoped,
        (scoped.agentMemoryModelSelection ?? scoped.textGenerationModelSelection).instanceId,
      ),
  );
  const save = (next: ModelSelection) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({ type: "error", title: gt`Memory model not saved`, description: reason });
      return;
    }
    updateSettings({ agentMemoryModelSelection: next });
  };
  const separate = mixed || picked !== null;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["agentMemoryModelSelection"]}
      {...setting("memory-model")}
      description={gt`Writes the timeline summaries. If it fails, T3 Code tries it again later and never switches to another model.`}
      status={
        !mixed && !available ? (
          <T>This model is turned off or missing. Pick another one, or turn it back on.</T>
        ) : leavesMachine ? (
          <T>Thread excerpts are sent to this model's provider.</T>
        ) : null
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
          {!separate ? (
            <span className="text-sm text-muted-foreground">
              <T>Same as text generation</T>
            </span>
          ) : usable.length === 0 ? (
            <span className="text-sm text-muted-foreground">
              <T>No text generation providers available.</T>
            </span>
          ) : (
            <>
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={active.instanceId}
                model={active.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
                  settings,
                  usableProviders,
                  active.instanceId,
                  active.model,
                )}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt`Memory model`}
                {...(mixed
                  ? { triggerLabel: gt`Mixed` }
                  : available
                    ? {}
                    : { triggerLabel: active.model })}
                getModelDisabledReason={modelDisabledReason}
                onInstanceModelChange={(instanceId, model) =>
                  save(pickModelSelection(mixed ? null : active, instanceId, model))
                }
              />
              {!mixed && activeEntry ? (
                <TraitsPicker
                  provider={activeEntry.driverKind}
                  models={activeEntry.models}
                  model={active.model}
                  modelOptions={active.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    save(createModelSelection(active.instanceId, active.model, options))
                  }
                />
              ) : null}
            </>
          )}
          <Switch
            mixed={mixed}
            checked={!mixed && picked !== null}
            disabled={!separate && usable.length === 0}
            onCheckedChange={(checked) =>
              checked
                ? save(createModelSelection(followed.instanceId, followed.model, followed.options))
                : updateSettings({ agentMemoryModelSelection: null })
            }
            aria-label={gt`Use a separate memory model`}
          />
        </div>
      }
    />
  );
}
