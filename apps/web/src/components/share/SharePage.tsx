import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { FileIcon, ImageIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { pickHomeProject } from "~/homeDraft";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { readNewThreadProject } from "~/lib/newThreadProject";
import { checkSharedFiles, placeShareInDraft, sharedPrompt } from "~/sharing/shareDraft";
import { type ReceivedShare, receivedSharesAtom, removeShare } from "~/sharing/shareInbox";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironment,
} from "~/state/environments";
import { environmentServerConfigsAtom } from "~/state/server";

import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

const SCRATCH = "scratch";

export function SharePage({
  id,
  error,
}: {
  readonly id: string | undefined;
  readonly error: "unreadable" | "storage" | undefined;
}) {
  const gt = useGT();
  const result = useAtomValue(receivedSharesAtom);
  if (error !== undefined) {
    return (
      <ShareMessage
        title={gt`Could not receive the share`}
        description={
          error === "unreadable"
            ? gt`T3 could not read that share. Try sharing it again.`
            : gt`The phone did not have room to save that share.`
        }
      />
    );
  }
  if (AsyncResult.isInitial(result)) return <SharePageFrame>{null}</SharePageFrame>;
  const shares = AsyncResult.getOrElse(result, () => null);
  if (shares === null) {
    return (
      <ShareMessage
        title={gt`Could not open your shares`}
        description={gt`This browser did not let T3 Code read its storage.`}
      />
    );
  }
  if (id === undefined) return <ShareList shares={shares} />;
  const share = shares.find((candidate) => candidate.id === id);
  return share === undefined ? (
    <ShareMessage title={gt`That share is no longer here.`} />
  ) : (
    <SharePreview share={share} />
  );
}

function SharePageFrame({ children }: { readonly children: ReactNode }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
    </SidebarInset>
  );
}

function ShareMessage({
  title,
  description,
}: {
  readonly title: string;
  readonly description?: string;
}) {
  return (
    <SharePageFrame>
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{title}</EmptyTitle>
          {description ? <EmptyDescription>{description}</EmptyDescription> : null}
        </EmptyHeader>
      </Empty>
    </SharePageFrame>
  );
}

function ShareList({ shares }: { readonly shares: ReadonlyArray<ReceivedShare> }) {
  const gt = useGT();
  if (shares.length === 0) {
    return (
      <ShareMessage
        title={gt`No shares waiting`}
        description={gt`Choose T3 Code in Android's share sheet to start a thread with a link, text or files.`}
      />
    );
  }
  return (
    <SharePageFrame>
      <div className="mx-auto w-full max-w-xl p-4 sm:py-10">
        <h1 className="font-semibold text-xl">
          <T>Waiting shares</T>
        </h1>
        <ul className="mt-4 divide-y divide-border border-y border-border">
          {shares.map((share) => (
            <li key={share.id}>
              <Link
                to="/share"
                search={{ id: share.id }}
                dir="auto"
                className="flex min-h-12 items-center py-2 text-sm hover:text-foreground"
              >
                <span className="line-clamp-2 wrap-anywhere">
                  {sharedPrompt(share).text || share.files.map((file) => file.name).join(", ")}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </SharePageFrame>
  );
}

function SharePreview({ share }: { readonly share: ReceivedShare }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const connected = useConnectedEnvironmentIds();
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const [picked, setPicked] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const projectKey = (project: EnvironmentProject) =>
    scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
  const home = pickHomeProject({
    projects,
    threads,
    connectedEnvironmentIds: connected,
    primary,
  });
  const homeTarget = home && readNewThreadProject(home);
  const choices = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null && project.isScratch !== true),
    threads,
    "updated_at",
  );
  const scratchId = scratchEnvironmentId(homeTarget?.environmentId ?? null);
  const defaultKey =
    homeTarget === null || homeTarget.isScratch === true ? SCRATCH : projectKey(homeTarget);
  const selected = picked ?? defaultKey;
  const project = choices.find((candidate) => projectKey(candidate) === selected);
  const environmentId = selected === SCRATCH ? scratchId : (project?.environmentId ?? null);
  const config = environmentId === null ? undefined : configs.get(environmentId);
  const ready = environmentId !== null && connected.includes(environmentId) && config !== undefined;
  const environmentLabels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  const label = (candidate: EnvironmentProject) =>
    environments.length > 1
      ? `${candidate.title} (${environmentLabels.get(candidate.environmentId) ?? ""})`
      : candidate.title;
  const items = [
    ...choices.map((candidate) => ({ value: projectKey(candidate), label: label(candidate) })),
    ...(scratchId === null ? [] : [{ value: SCRATCH, label: gt`No project` }]),
  ];

  const prompt = sharedPrompt(share);
  // Unknown limits reject nothing yet; Start draft waits for the server's answer.
  const files = checkSharedFiles(
    share.files,
    config === undefined
      ? Number.POSITIVE_INFINITY
      : (config.environment.capabilities.fileAttachments?.maxUploadBytes ?? null),
    m,
  );
  const nothingToAttach =
    prompt.text.length === 0 && files.every(({ rejection }) => rejection !== null);

  const start = async () => {
    setStarting(true);
    const failed = (description: string) => {
      setStarting(false);
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Could not start the draft`, description }),
      );
    };
    const target =
      project ?? (environmentId === null ? null : await openScratchProject(environmentId));
    if (target === null) {
      setStarting(false);
      return;
    }
    const opened = await handleNewThread(scopeProjectRef(target.environmentId, target.id), {
      replace: true,
    }).catch(() => null);
    if (opened === null) {
      failed(gt`The share is still here. Try again.`);
      return;
    }
    // This page is gone from here on, so problems are shown as toasts.
    const placed = await placeShareInDraft(opened.draftId, share, files, m).catch(() => null);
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

  return (
    <SharePageFrame>
      <div className="mx-auto flex w-full max-w-xl flex-col gap-5 p-4 sm:py-10">
        <h1 className="font-semibold text-xl">
          <T>Start a thread from this share</T>
        </h1>
        {prompt.text.length > 0 ? (
          <p
            dir="auto"
            className="max-h-64 overflow-y-auto rounded-lg border border-border p-3 text-sm whitespace-pre-wrap wrap-anywhere"
          >
            {prompt.text}
          </p>
        ) : null}
        {files.length > 0 ? (
          <ul aria-label={gt`Shared files`} className="flex flex-col gap-3 text-sm">
            {files.map(({ file, kind, rejection }, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a share's files never reorder and can repeat a name
              <li key={index} className="flex items-start gap-2">
                {kind === "image" ? (
                  <ImageIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
                ) : (
                  <FileIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-icon-muted" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex gap-3">
                    <span dir="auto" className="min-w-0 flex-1 truncate">
                      {file.name}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {formatAttachmentSize(file.size, m, locale)}
                    </span>
                  </div>
                  {rejection === null ? null : (
                    <p className="mt-0.5 text-destructive-foreground wrap-anywhere">{rejection}</p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {items.length > 0 ? (
          <Select
            items={items}
            value={selected}
            onValueChange={(value) => {
              if (value !== null) setPicked(value);
            }}
          >
            <SelectTrigger aria-label={gt`Project for the new thread`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {items.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!ready || starting || nothingToAttach} onClick={() => void start()}>
            {ready ? <T>Start draft</T> : <T>Waiting for connection…</T>}
          </Button>
          <Button variant="outline" disabled={starting} onClick={() => void discard()}>
            <T>Discard</T>
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">
          <T>Nothing is sent until you press send in the thread.</T>
        </p>
      </div>
    </SharePageFrame>
  );
}
