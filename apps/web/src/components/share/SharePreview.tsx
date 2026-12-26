import {
  incomingShareMessage,
  incomingShareSendBlock,
  searchIncomingShareDestinations,
  sharedLink,
} from "@t3tools/client-runtime/incoming-share";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { checkSharedFiles, placeShareInDraft, sharedPrompt } from "~/sharing/shareDraft";
import { type ReceivedShare, removeShare } from "~/sharing/shareInbox";
import { sendShareFromComposer } from "~/sharing/shareSend";
import { usePaletteThreadShells, useProjects } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { linkPreviewAtom, readLinkPreview } from "~/state/linkPreview";
import { useOlderSettledShelf } from "~/state/olderSettledShelf";
import { useThreadSearch } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { environmentServerConfigsAtom } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";

import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ShareContentCard } from "./ShareContentCard";
import { ShareModelPicker } from "./ShareModelPicker";
import {
  SCRATCH_DESTINATION,
  ShareDestinationPicker,
  shareDestinationKey,
} from "./ShareDestinationPicker";

/** What the linked page says about itself, asked of a machine that can look, not of this phone. */
function useSharedLinkPreview(link: string | null) {
  const connected = useConnectedEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const canPreview = (id: EnvironmentId) =>
    connected.includes(id) && configs.get(id)?.environment.capabilities.linkPreviews === true;
  const environmentId =
    primary !== null && canPreview(primary) ? primary : (connected.find(canPreview) ?? null);
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const atom =
    link !== null && environmentId !== null && allowed
      ? linkPreviewAtom(environmentId, link)
      : null;
  const { data, isPending } = useEnvironmentQuery(atom);
  return { atom, preview: data, loading: isPending && data === null };
}

export function SharePreview({ share }: { readonly share: ReceivedShare }) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const navigate = useNavigate();
  const connected = useConnectedEnvironmentIds();
  const allProjects = useProjects();
  const allThreads = usePaletteThreadShells();
  const { environments } = useEnvironments();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const [query, setQuery] = useState("");
  const [now] = useState(() => Date.now());
  const [message, setMessage] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  // Not remembered: each share, and each project picked, starts on the model a new thread gets.
  const [modelPick, setModelPick] = useState<{
    readonly destination: string;
    readonly selection: ModelSelection;
  } | null>(null);
  const [delivering, setDelivering] = useState<"send" | "compose" | null>(null);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(connected, query, { titlesOnly: true });

  const threads = allThreads.filter((thread) => connected.includes(thread.environmentId));
  // Only for the Settled count: nothing here pages in the older threads.
  const olderSettled = useOlderSettledShelf({
    scopes: resolveOlderSettledScopes({ environmentIds: connected }),
    expanded: false,
    visibleCount: 0,
  });
  const projects = allProjects.filter((project) => connected.includes(project.environmentId));
  const projectsByKey = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project,
    ]),
  );
  const projectOf = (thread: EnvironmentThreadShell) =>
    projectsByKey.get(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
  const choices = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null && project.isScratch !== true),
    threads,
    "updated_at",
  );
  // A pick stays picked while a search hides its row.
  const thread = threads.find((candidate) => shareDestinationKey("thread", candidate) === picked);
  const destinations = searchIncomingShareDestinations<EnvironmentThreadShell, EnvironmentProject>({
    threads,
    projects: choices,
    projectTitle: (thread) => projectOf(thread)?.title ?? null,
    query,
    now,
    unloadedSettledCount: olderSettled.unloadedCount(threads),
    picked: thread,
  });
  const scratchId = scratchEnvironmentId(connected[0] ?? null);
  const machineLabels = new Map<string, string>(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const machineLabel = (environmentId: string) =>
    environments.length > 1 ? (machineLabels.get(environmentId) ?? null) : null;

  const project = choices.find((candidate) => shareDestinationKey("project", candidate) === picked);
  const environmentId =
    thread?.environmentId ??
    project?.environmentId ??
    (picked === SCRATCH_DESTINATION ? scratchId : null);
  const config = environmentId === null ? undefined : configs.get(environmentId);
  const chosenModel =
    project !== undefined && modelPick?.destination === picked ? modelPick.selection : null;
  const threadDraft = useComposerDraftStore((store) =>
    thread === undefined
      ? null
      : store.getComposerDraft(scopeThreadRef(thread.environmentId, thread.id)),
  );

  const prompt = sharedPrompt(share);
  const link = sharedLink(prompt.text);
  const { atom: previewAtom, preview, loading } = useSharedLinkPreview(link);
  // Unknown limits reject nothing yet; both buttons wait for the destination's own.
  const files = checkSharedFiles(
    share.files,
    config === undefined
      ? Number.POSITIVE_INFINITY
      : (config.environment.capabilities.fileAttachments?.maxUploadBytes ?? null),
    m,
    (threadDraft?.images.length ?? 0) + (threadDraft?.files.length ?? 0),
  );
  const nothingToSend =
    prompt.text === "" &&
    message.trim() === "" &&
    files.every(({ rejection }) => rejection !== null);
  const sendBlock = incomingShareSendBlock({
    hasDraft: composerDraftHasUserContent(threadDraft),
    waitsOnUser: thread?.hasPendingApprovals === true || thread?.hasPendingUserInput === true,
    sharedTextLeads: message.trim() === "",
    sharedText: prompt.text,
  });
  const disabled = config === undefined || nothingToSend || delivering !== null;

  const openDestination = async (): Promise<ComposerThreadTarget | null> => {
    if (thread) {
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(ref),
        replace: true,
      });
      return ref;
    }
    const target =
      project ?? (environmentId === null ? null : await openScratchProject(environmentId));
    if (target === null) return null;
    const opened = await handleNewThread(scopeProjectRef(target.environmentId, target.id), {
      replace: true,
      ...(chosenModel === null ? {} : { modelSelection: chosenModel }),
    });
    return opened?.draftId ?? null;
  };

  const deliver = async (mode: "send" | "compose") => {
    setDelivering(mode);
    const details = previewAtom === null ? null : await readLinkPreview(previewAtom);
    const failed = (description: string) => {
      setDelivering(null);
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Could not share`, description }),
      );
    };
    const target = await openDestination().catch(() => null);
    if (target === null) {
      failed(gt`The share is still here. Try again.`);
      return;
    }
    // This page is gone from here on, so problems are shown as toasts.
    const text = incomingShareMessage({ message, sharedText: prompt.text, preview: details }, m);
    const placed = await placeShareInDraft(target, { ...prompt, text }, files, m).catch(() => null);
    if (placed === null) {
      failed(gt`Part of the share is missing. Open the share page to try again.`);
      return;
    }
    if (placed.rejections.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Some shared files were skipped`,
          description: placed.rejections.join("\n"),
          timeout: 0,
        }),
      );
    }
    // The person chose Send knowing which files would not make it, and with no draft in the way.
    const asSeen =
      !placed.joinedDraft &&
      placed.rejections.length === files.filter(({ rejection }) => rejection !== null).length;
    if (mode === "send" && asSeen) sendShareFromComposer(target, placed.text, router);
    else placed.announce();
    await placed.stored;
    await removeShare(share.id).catch(() => undefined);
  };

  const discard = async () => {
    const removed = await removeShare(share.id).then(
      () => true,
      () => false,
    );
    if (removed) await navigate({ to: "/", replace: true });
    else toastManager.add({ type: "error", title: gt`Could not discard the share` });
  };

  const hint =
    picked === null && connected.length > 0
      ? gt`Choose where to send this.`
      : config === undefined
        ? gt`Waiting for connection…`
        : sendBlock === "draft"
          ? gt`This thread already has a draft. Open it in the composer to add the share below it.`
          : sendBlock === "waiting"
            ? gt`This thread is waiting for your answer, so open the share in the composer instead.`
            : sendBlock === "command"
              ? gt`The shared text starts with a slash, so check it in the composer first.`
              : null;

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="font-semibold text-xl">
          <T>Share to T3 Code</T>
        </h1>
        <Button
          variant="ghost"
          size="sm"
          disabled={delivering !== null}
          onClick={() => void discard()}
        >
          <T>Discard</T>
        </Button>
      </div>
      <ShareDestinationPicker
        query={query}
        onQueryChange={setQuery}
        destinations={destinations}
        connected={connected.length > 0}
        scratchAvailable={scratchId !== null}
        projectOf={projectOf}
        machineLabel={machineLabel}
        value={picked}
        onValueChange={setPicked}
      />
      <ShareContentCard
        prompt={prompt}
        files={files}
        link={link}
        preview={preview}
        previewLoading={loading}
      />
      <Textarea
        rows={1}
        aria-label={gt`Add a message`}
        placeholder={gt`Add a message (optional)`}
        value={message}
        onChange={(event) => setMessage(event.target.value)}
      />
      {hint === null ? null : <p className="text-muted-foreground text-xs">{hint}</p>}
      {project !== undefined && config !== undefined && picked !== null ? (
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-muted-foreground text-xs">{gt`Model`}</span>
          <ShareModelPicker
            project={project}
            serverSettings={config.settings}
            now={now}
            pick={chosenModel}
            onPick={(selection) => setModelPick({ destination: picked, selection })}
          />
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <Button disabled={disabled || sendBlock !== null} onClick={() => void deliver("send")}>
          {delivering === "send" ? <T>Sending…</T> : <T>Send</T>}
        </Button>
        <Button variant="outline" disabled={disabled} onClick={() => void deliver("compose")}>
          <T>Open in composer</T>
        </Button>
      </div>
    </div>
  );
}
