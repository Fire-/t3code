import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** The model a new thread in the project starts on instead of the sticky one, or null to keep it. */
export function resolveNewThreadModelSeed(input: {
  readonly projectRef: ScopedProjectRef;
  readonly project: EnvironmentProject | null;
  readonly settings: ServerSettings | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly stickyActiveProvider: ProviderInstanceId | null;
  readonly now: number;
}): ModelSelection | null {
  const { projectRef, project, settings, providers } = input;
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (input.stickyActiveProvider !== null || !settings
        ? null
        : resolveProjectDefaultProviderModelSelection(providers, settings, projectRef.projectId)),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: input.now,
  });
  return resolution.fallback ? resolution.selection : defaultSelection;
}

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const selection = resolveNewThreadModelSeed({
    projectRef,
    project: readProject(projectRef),
    settings: readEnvironment(projectRef.environmentId)?.serverConfig?.settings,
    providers: readEnvironmentProviders(projectRef.environmentId) ?? [],
    stickyActiveProvider: useComposerDraftStore.getState().stickyActiveProvider,
    now: Date.now(),
  });
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
