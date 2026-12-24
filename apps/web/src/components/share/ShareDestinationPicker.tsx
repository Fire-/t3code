import type { IncomingShareDestinations } from "@t3tools/client-runtime/incoming-share";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { getThreadSortTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { T, useGT } from "gt-react";
import { MessageSquareDashedIcon, MessageSquareIcon, SearchIcon } from "lucide-react";
import type { ReactNode } from "react";

import { textDirection } from "~/textDirection";

import { ProjectFavicon } from "../ProjectFavicon";
import { RelativeTime } from "../RelativeTime";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Radio, RadioGroup } from "../ui/radio-group";

export const SCRATCH_DESTINATION = "scratch";

export function shareDestinationKey(
  kind: "thread" | "project",
  { environmentId, id }: { readonly environmentId: string; readonly id: string },
): string {
  return JSON.stringify([kind, environmentId, id]);
}

function DestinationRow({
  value,
  icon,
  title,
  detail,
}: {
  readonly value: string;
  readonly icon: ReactNode;
  readonly title: string;
  readonly detail: ReactNode;
}) {
  return (
    <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-accent/50 has-data-checked:bg-accent">
      <span className="flex size-5 shrink-0 items-center justify-center text-icon-muted">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm" dir={textDirection(title)}>
          {title}
        </span>
        <span className="block truncate text-muted-foreground text-xs">{detail}</span>
      </span>
      <Radio value={value} />
    </label>
  );
}

function DestinationSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section>
      <h2 className="px-2 pt-3 pb-1 font-medium text-muted-foreground text-xs">{title}</h2>
      {children}
    </section>
  );
}

export function ShareDestinationPicker({
  query,
  onQueryChange,
  destinations,
  connected,
  scratchAvailable,
  projectOf,
  machineLabel,
  value,
  onValueChange,
}: {
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly destinations: IncomingShareDestinations<EnvironmentThreadShell, EnvironmentProject>;
  readonly connected: boolean;
  readonly scratchAvailable: boolean;
  readonly projectOf: (thread: EnvironmentThreadShell) => EnvironmentProject | undefined;
  /** Null with a single machine, where naming it says nothing. */
  readonly machineLabel: (environmentId: string) => string | null;
  readonly value: string | null;
  readonly onValueChange: (value: string) => void;
}) {
  const gt = useGT();
  const searching = query.trim() !== "";
  const place = (name: string | undefined, environmentId: string) => {
    const names = [name, machineLabel(environmentId)].filter((part) => part != null);
    return names.map((part, index) => (
      // oxlint-disable-next-line react/no-array-index-key -- a project and a machine, always in that order
      <span key={index}>
        {index > 0 ? " · " : null}
        <bdi>{part}</bdi>
      </span>
    ));
  };
  return (
    <div className="flex min-h-40 flex-1 flex-col gap-2">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label={gt`Search threads and projects`}
          placeholder={gt`Search threads and projects`}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
      </InputGroup>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <RadioGroup
          aria-label={gt`Send to`}
          value={value}
          onValueChange={(next) => onValueChange(next as string)}
        >
          <div>
            {scratchAvailable && !searching ? (
              <DestinationRow
                value={SCRATCH_DESTINATION}
                icon={<MessageSquareDashedIcon className="size-4" />}
                title={gt`New scratch thread`}
                detail={<T>Without a project</T>}
              />
            ) : null}
            {destinations.map((section) =>
              section.kind === "threads" ? (
                <DestinationSection
                  key="threads"
                  title={searching ? gt`Threads` : gt`Recent threads`}
                >
                  {section.items.map((thread) => {
                    const project = projectOf(thread);
                    const activeAt = new Date(getThreadSortTimestamp(thread, "updated_at"));
                    return (
                      <DestinationRow
                        key={shareDestinationKey("thread", thread)}
                        value={shareDestinationKey("thread", thread)}
                        icon={
                          project && project.isScratch !== true ? (
                            <ProjectFavicon project={project} className="size-4" />
                          ) : (
                            <MessageSquareIcon className="size-4" />
                          )
                        }
                        title={thread.title || gt`Untitled thread`}
                        detail={
                          <>
                            {place(project?.title, thread.environmentId)}
                            {" · "}
                            <RelativeTime timestamp={activeAt.toISOString()} />
                          </>
                        }
                      />
                    );
                  })}
                </DestinationSection>
              ) : (
                <DestinationSection key="projects" title={gt`New thread in a project`}>
                  {section.items.map((project) => (
                    <DestinationRow
                      key={shareDestinationKey("project", project)}
                      value={shareDestinationKey("project", project)}
                      icon={<ProjectFavicon project={project} className="size-4" />}
                      title={project.title}
                      detail={
                        <>
                          <T>New thread</T>
                          {machineLabel(project.environmentId) === null ? null : (
                            <>
                              {" · "}
                              {place(undefined, project.environmentId)}
                            </>
                          )}
                        </>
                      }
                    />
                  ))}
                </DestinationSection>
              ),
            )}
          </div>
        </RadioGroup>
        {destinations.length === 0 && connected ? (
          <p className="px-2 py-6 text-center text-muted-foreground text-sm">
            {searching ? <T>No threads or projects found.</T> : <T>No threads or projects yet.</T>}
          </p>
        ) : null}
      </div>
    </div>
  );
}
