import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { createModelSelection, normalizeModelSlug } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useMessages } from "gt-react";
import { useShallow } from "zustand/react/shallow";

import { newThreadDraftModelState, useComposerDraftStore } from "~/composerDraftStore";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { resolveNewThreadModelSeed } from "~/lib/seedDraftModelSelection";
import { type AppModelOption, getAppModelOptionsForInstance } from "~/modelSelection";
import {
  NO_PROVIDER_MODEL_SELECTION,
  resolveProjectDefaultProviderModelSelection,
} from "~/providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";

import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import { resolveComposerTraitsInput } from "../chat/composerProviderState";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { resolveComposerProviderModel } from "../chat/useComposerProviderModel";
import { resolveComposerModelPick } from "../chat/useComposerSelection";

/**
 * The composer's model picker for the thread a share starts in a project. It shows what that
 * thread would open with, and a pick goes to that thread only: nothing remembers it.
 */
export function ShareModelPicker({
  project,
  serverSettings,
  now,
  pick,
  onPick,
}: {
  readonly project: EnvironmentProject;
  readonly serverSettings: ServerSettings;
  /** When the share screen opened, for usage limits that reset. */
  readonly now: number;
  readonly pick: ModelSelection | null;
  readonly onPick: (selection: ModelSelection) => void;
}) {
  const m = useMessages();
  const settings = useEnvironmentSettings(project.environmentId);
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(project.environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const providerStatuses = resolveProvidersForCwd(providers, project.workspaceRoot);
  const sticky = useComposerDraftStore(
    useShallow((store) => ({
      stickyModelSelectionByProvider: store.stickyModelSelectionByProvider,
      stickyActiveProvider: store.stickyActiveProvider,
    })),
  );
  const rememberedOptions = useComposerDraftStore((store) => store.stickyOptionsByModelByProvider);
  const draft = newThreadDraftModelState(
    sticky,
    resolveNewThreadModelSeed({
      projectRef: scopeProjectRef(project.environmentId, project.id),
      project,
      settings: serverSettings,
      providers,
      stickyActiveProvider: sticky.stickyActiveProvider,
      now,
    }),
    pick,
  );
  // The thread and project models ChatView hands a new draft's composer.
  const configured = resolveProjectSettings(settings, project.id, project).settings
    .defaultModelSelection;
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      configured ?? resolveProjectDefaultProviderModelSelection(providers, settings, project.id),
    fallbackSelection: settings.fallbackModelSelection,
    providers,
    settings,
    projectId: project.id,
    now,
  });
  const projectModelSelection = resolution.fallback ? resolution.selection : configured;
  const threadModelSelection = projectModelSelection ?? NO_PROVIDER_MODEL_SELECTION;
  const shown = resolveComposerProviderModel({
    providerStatuses,
    settings,
    activeProjectId: project.id,
    draftModelState: draft,
    threadModelSelection,
    projectModelSelection,
    promptInjectionState: "none",
    threadStarted: false,
    candidateInstanceIds: [threadModelSelection.instanceId, projectModelSelection?.instanceId],
    lockedProvider: null,
    lockedInstanceId: threadModelSelection.instanceId,
  });
  if (shown.selectedProviderEntry === undefined) return null;

  const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>(
    shown.providerInstanceEntries.map((entry) => [
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === shown.selectedInstanceId ? shown.selectedModel : null,
        { keepHiddenSelection: true },
      ),
    ]),
  );
  const pickerModel = (modelOptionsByInstance.get(shown.selectedInstanceId) ?? []).some(
    (option) => option.slug === shown.selectedModel,
  )
    ? shown.selectedModel
    : (normalizeModelSlug(shown.selectedModel, shown.selectedProvider) ?? shown.selectedModel);
  const traitsInput = resolveComposerTraitsInput({
    provider: shown.selectedProvider,
    instanceId: shown.selectedInstanceId,
    model: shown.selectedModel,
    models: shown.selectedProviderModels,
    modelOptions: shown.composerModelOptions?.[shown.selectedInstanceId],
    promptUltrathink: "none",
    onPromptEdit: () => {},
    onModelOptionsChange: (options) =>
      onPick(
        createModelSelection(
          shown.selectedInstanceId,
          shown.selectedModel,
          options?.length ? options : undefined,
        ),
      ),
  });
  // Ultrathink is written into the prompt, which this screen does not edit.
  const traits = traitsInput && { ...traitsInput, allowPromptInjectedEffort: false };
  const effort = describeComposerEffort(traits, settings.effortDisplay, "sm", m);
  const shownInstanceId = draft.activeProvider ?? threadModelSelection.instanceId;
  const shownSelection = draft.modelSelectionByProvider[shownInstanceId] ?? threadModelSelection;

  return (
    <ProviderModelPicker
      environmentId={project.environmentId}
      workspaceCwd={project.workspaceRoot}
      activeInstanceId={shown.selectedInstanceId}
      model={pickerModel}
      lockedProvider={null}
      instanceEntries={shown.providerInstanceEntries}
      modelOptionsByInstance={modelOptionsByInstance}
      triggerClassName="group/model-trigger min-w-13 data-popup-open:bg-accent data-popup-open:text-foreground"
      triggerSuffix={effort.suffix}
      triggerDetail={effort.detail}
      effortColumn={<ComposerEffortColumn traits={traits} />}
      footer={<ComposerPickerFooter traits={traits} />}
      onInstanceModelChange={(instanceId, model) => {
        const next = resolveComposerModelPick({
          instanceId,
          model,
          settings,
          providers: providerStatuses,
          threadSelection: threadModelSelection,
          threadStarted: false,
          currentSelection: shownSelection,
          rememberedOptions: rememberedOptions[instanceId],
        });
        // Picking the shown model again keeps its options, as in the composer.
        const repick =
          instanceId === shownInstanceId &&
          shownSelection.instanceId === instanceId &&
          shownSelection.model === next?.model;
        if (next !== null && !repick) onPick(next);
      }}
    />
  );
}
