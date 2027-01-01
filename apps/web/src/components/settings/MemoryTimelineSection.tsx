import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type MemoryTimelineEntry } from "@t3tools/contracts/memory";
import { T, useGT, useLocale, Var } from "gt-react";
import { ChevronRightIcon, MoreHorizontalIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingsLoadingNotice, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsThreadLink } from "./SettingsThreadLink";
import { useScopedSettings } from "./useScopedSettings";

/** The entry to delete, or the whole project's timeline. */
type Deletion = MemoryTimelineEntry | "all";

interface TimelineScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Absent for a client that may only read. */
  readonly onDelete?: (entry: MemoryTimelineEntry) => void;
}

export function MemoryTimelineSection({
  environmentId,
  projectId,
  projectName,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly projectName: string;
}) {
  const setting = useSearchableSetting();
  const full = useScopedSettings((settings) => settings.agentMemory === "full");
  const canOperate = useAtomValue(
    serverEnvironment.deleteMemoryTimeline.permissionAtom(environmentId),
  );
  const timeline = useEnvironmentQuery(
    projectId === null
      ? null
      : serverEnvironment.memoryTimeline({ environmentId, input: { projectId } }),
  );
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  const entries = timeline.data?.entries ?? null;
  const message = (content: React.ReactNode) => (
    <p className="px-4 py-3 text-sm text-muted-foreground">{content}</p>
  );
  return (
    <SettingsSection
      {...setting("memory-timeline")}
      headerAction={
        canOperate && entries !== null && entries.length > 0 ? (
          <Button size="xs" variant="outline" onClick={() => setDeletion("all")}>
            <Trash2Icon className="size-3" aria-hidden />
            <T>Clear timeline</T>
          </Button>
        ) : null
      }
    >
      {projectId === null ? (
        message(<T>Choose a project at the top to see its timeline.</T>)
      ) : timeline.error !== null ? (
        <p role="alert" className="px-4 py-3 text-sm text-destructive">
          {timeline.error}
        </p>
      ) : entries === null ? (
        <div className="px-4 py-3">
          <SettingsLoadingNotice />
        </div>
      ) : (
        <>
          {full
            ? entries.length === 0
              ? message(
                  <T>
                    Nothing yet. A thread gets an entry once it has been quiet for about ten
                    minutes.
                  </T>,
                )
              : null
            : message(
                <T>
                  Nothing is added to the timeline, or read from it, unless agent memory is set to
                  Full.
                </T>,
              )}
          <TimelineRows
            environmentId={environmentId}
            projectId={projectId}
            entries={entries}
            {...(canOperate ? { onDelete: setDeletion } : {})}
          />
        </>
      )}
      {deletion === null || projectId === null ? null : (
        <DeleteTimelineDialog
          environmentId={environmentId}
          projectId={projectId}
          projectName={projectName}
          deletion={deletion}
          onClose={() => setDeletion(null)}
        />
      )}
    </SettingsSection>
  );
}

function TimelineRows({
  entries,
  ...scope
}: TimelineScope & { readonly entries: ReadonlyArray<MemoryTimelineEntry> }) {
  // The server lists oldest first, as notes do. People look for recent work.
  return entries
    .toReversed()
    .map((entry) => <TimelineRow key={entry.id} entry={entry} {...scope} />);
}

function TimelineRow({ entry, ...scope }: TimelineScope & { readonly entry: MemoryTimelineEntry }) {
  const gt = useGT();
  const locale = useLocale();
  const partsId = useId();
  const [open, setOpen] = useState(false);
  const { onDelete } = scope;
  const dates = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).formatRange(new Date(entry.firstDate), new Date(entry.lastDate));
  return (
    <div>
      <div
        className={cn(
          "flex items-start gap-1 py-3 pr-1.5 sm:pr-4 sm:pl-2",
          entry.expandable ? "pl-0.5" : "pl-3",
        )}
      >
        {entry.expandable ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-expanded={open}
            aria-controls={partsId}
            aria-label={gt`Show what ${{ entry: entry.id }} sums up`}
            onClick={() => setOpen(!open)}
          >
            <ChevronRightIcon
              className={cn(
                "size-4 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
          </Button>
        ) : (
          <span aria-hidden className="hidden size-7 shrink-0 sm:block" />
        )}
        <div className="min-w-0 flex-1 space-y-1 pt-0.5">
          {entry.text === null ? (
            <p className="text-sm text-muted-foreground italic">
              <T>No summary yet.</T>
            </p>
          ) : (
            <p dir="auto" className="text-sm text-foreground wrap-anywhere">
              {entry.text}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-mono">{entry.id}</span>
            <span>{dates}</span>
            {entry.thread === null ? null : (
              <SettingsThreadLink environmentId={scope.environmentId} reference={entry.thread} />
            )}
          </div>
        </div>
        {!entry.expandable && onDelete !== undefined ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Actions for ${{ entry: entry.id }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                variant="destructive"
                className="pointer-coarse:min-h-11"
                onClick={() => onDelete(entry)}
              >
                <Trash2Icon />
                <T context="verb, delete the timeline entry">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
      {open ? (
        <div
          id={partsId}
          className="ml-2.5 divide-y divide-border/50 border-l border-border/50 sm:ml-5"
        >
          <TimelineParts entry={entry} {...scope} />
        </div>
      ) : null}
    </div>
  );
}

function TimelineParts({
  entry,
  ...scope
}: TimelineScope & { readonly entry: MemoryTimelineEntry }) {
  const { environmentId, projectId } = scope;
  const parts = useEnvironmentQuery(
    serverEnvironment.memoryTimeline({ environmentId, input: { projectId, node: entry.id } }),
  );
  if (parts.error !== null) {
    return (
      <p role="alert" className="px-4 py-3 text-sm text-destructive">
        {parts.error}
      </p>
    );
  }
  if (parts.data === null) {
    return (
      <div className="px-4 py-3">
        <SettingsLoadingNotice />
      </div>
    );
  }
  return <TimelineRows entries={parts.data.entries} {...scope} />;
}

function DeleteTimelineDialog({
  environmentId,
  projectId,
  projectName,
  deletion,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly deletion: Deletion;
  readonly onClose: () => void;
}) {
  const remove = useAtomCommand(serverEnvironment.deleteMemoryTimeline, { reportFailure: false });
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);
  const all = deletion === "all";
  const confirm = async () => {
    setDeleting(true);
    const result = await remove({
      environmentId,
      input: { projectId, ...(all ? {} : { node: deletion.id }) },
    });
    setDeleting(false);
    if (result._tag === "Success") return onClose();
    if (!isAtomCommandInterrupted(result)) setFailed(true);
  };
  return (
    <AlertDialog
      open
      onOpenChange={(next) => {
        if (!next && !deleting) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {all ? (
              <T>
                Clear the timeline of <Var>{projectName}</Var>?
              </T>
            ) : (
              <T>
                Delete <Var>{deletion.id}</Var>?
              </T>
            )}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {all ? (
              <T>
                This deletes every entry and cannot be undone. The threads themselves stay, open
                threads keep the note they have, and new work still adds entries.
              </T>
            ) : (
              <T>
                This cannot be undone. Summaries that include this entry are written again without
                it. The thread itself stays, and open threads keep the note they have.
              </T>
            )}
          </AlertDialogDescription>
          {failed ? (
            <p role="alert" className="text-sm text-destructive">
              <T>The environment could not save the change.</T>
            </p>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
            {all ? <T>Clear timeline</T> : <T>Delete entry</T>}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
