import { useAtomValue } from "@effect/atom-react";
import { groupMemoryFacts } from "@t3tools/client-runtime/memory-facts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AgentMemoryMode, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  MEMORY_BLOCK_MAX_BYTES,
  MEMORY_FACT_MAX_BYTES,
  type MemoryFact,
  MemoryRequestError,
} from "@t3tools/contracts/memory";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { byteLength, singleLine } from "@t3tools/shared/memoryText";
import * as Schema from "effect/Schema";
import { getMessages, msg, T, useGT, useLocale, useMessages, Var, type Msg } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BrainIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { textDirection } from "~/textDirection";
import { useProjects } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PageEmptyState } from "../PageEmptyState";
import { RelativeTime } from "../RelativeTime";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { MemoryModelRow } from "./MemoryModelRow";
import { MemoryTimelineSection } from "./MemoryTimelineSection";
import {
  SettingResetButton,
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsThreadLink } from "./SettingsThreadLink";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const GLOBAL = "global";

const REASON_MESSAGES: Record<MemoryRequestError["reason"], string | Msg> = {
  unavailable: msg("Memory could not start on this environment. Its server log says why."),
  "not-found": msg("That fact was already deleted."),
  size: msg("The fact is empty or too long."),
  secret: msg("This looks like it contains a password, token or key."),
  duplicate: msg("Another saved fact already says exactly this."),
  inactive: msg("A newer fact already replaced this one."),
  failed: msg("The environment could not save the change."),
};

const isMemoryRequestError = Schema.is(MemoryRequestError);

function failureReason(result: Parameters<typeof squashAtomCommandFailure>[0]) {
  const error = squashAtomCommandFailure(result);
  return isMemoryRequestError(error) ? error.reason : "failed";
}

export function MemorySettingsPanel() {
  const setting = useSearchableSetting();
  const { environment, configPending, target } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  const supported = environment?.serverConfig?.environment.capabilities.agentMemory === true;
  return (
    <SettingsPageContainer>
      {connected && supported ? (
        <>
          <MemoryModeSection />
          <EnvironmentMemory
            key={environment.environmentId}
            environment={environment}
            projectId={target?.projectId ?? null}
          />
        </>
      ) : (
        <SettingsSection {...setting("agent-memory")}>
          <div className="px-4 py-3 text-sm text-muted-foreground">
            {connected && environment.serverConfig !== null ? (
              <T>
                Update T3 Code on <Var>{environment.label}</Var> to use memory.
              </T>
            ) : connected || configPending ? (
              <SettingsLoadingNotice />
            ) : (
              <T>Connect an environment to manage what its agents remember.</T>
            )}
          </div>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

const MODE_LABELS: Record<AgentMemoryMode, string> = {
  off: msg("Off"),
  facts: msg("Facts"),
  full: msg("Full"),
};
const MODE_DESCRIPTIONS: Record<AgentMemoryMode, string> = {
  off: msg("Agents save nothing, and new threads start without a note."),
  facts: msg(
    "Agents save short facts, and each new thread starts with a note of them. A fact learned with one provider can be sent to any other provider you use.",
  ),
  full: msg(
    "Agents save short facts, and T3 Code sums up finished work in a timeline. Each new thread starts with a note of both. The memory model receives parts of your chats to write the summaries, and any provider you use can receive the note.",
  ),
};

function MemoryModeSection() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const mode = useScopedSettings((settings) => settings.agentMemory);
  const mixed = useScopedSettingsMixed(["agentMemory"]);
  const updateSettings = useUpdateScopedSettings();
  const row = setting("agent-memory");
  return (
    <SettingsSection title={gt`Memory`} hideTitle>
      <SettingsRow
        serverScoped
        settingKeys={["agentMemory"]}
        {...row}
        description={
          mixed
            ? gt`The selected targets use different memory modes.`
            : messages(MODE_DESCRIPTIONS[mode])
        }
        status={<T>A change applies to new threads. Open threads keep the note they have.</T>}
        resetAction={
          mode !== DEFAULT_UNIFIED_SETTINGS.agentMemory ? (
            <SettingResetButton
              ariaLabel={gt`Reset agent memory to default`}
              onClick={() => updateSettings({ agentMemory: DEFAULT_UNIFIED_SETTINGS.agentMemory })}
            />
          ) : null
        }
        control={
          <Select
            value={mixed ? null : mode}
            onValueChange={(value) => {
              if (value !== null) updateSettings({ agentMemory: value });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-32" aria-label={row.title}>
              <SelectValue>
                {(value: AgentMemoryMode | null) =>
                  value === null ? gt`Mixed` : messages(MODE_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {AgentMemoryMode.literals.map((value) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {messages(MODE_LABELS[value])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <MemoryModelRow />
    </SettingsSection>
  );
}

type OpenDialog =
  | { readonly kind: "add" }
  | { readonly kind: "edit" | "delete"; readonly fact: MemoryFact };

function EnvironmentMemory({
  environment,
  projectId,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environmentId } = environment;
  const facts = useEnvironmentQuery(
    serverEnvironment.memoryFactsLive({ environmentId, input: {} }),
  );
  const canOperate = useAtomValue(serverEnvironment.saveMemoryFact.permissionAtom(environmentId));
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<OpenDialog | null>(null);

  const snapshot = facts.data;
  const groups = snapshot === null ? null : groupMemoryFacts(snapshot, { projectId, query });
  const searching = singleLine(query) !== "";
  const nothingActive = groups?.global.length === 0 && groups.projects.length === 0;
  const row = (fact: MemoryFact, extra: { searchOnly?: boolean; projectName?: string } = {}) => (
    <MemoryFactRow
      key={fact.id}
      environmentId={environmentId}
      fact={fact}
      canOperate={canOperate}
      onOpen={(kind) => setDialog({ kind, fact })}
      {...extra}
    />
  );
  const projectName = (id: ProjectId | null) =>
    id === null
      ? gt`Global`
      : (projects.find((project) => project.id === id)?.title ??
          snapshot?.removedProjects.find((project) => project.projectId === id)?.title ??
          "") ||
        gt`Unnamed project`;

  return (
    <>
      <SettingsSection
        {...setting("memory-facts")}
        headerAction={
          canOperate && snapshot !== null ? (
            <Button size="xs" variant="outline" onClick={() => setDialog({ kind: "add" })}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add fact</T>
            </Button>
          ) : null
        }
      >
        {snapshot !== null && snapshot.facts.length > 0 ? (
          <div className="px-3 py-3 sm:px-4">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                type="text"
                role="searchbox"
                enterKeyHint="search"
                spellCheck={false}
                autoComplete="off"
                aria-label={gt`Search facts`}
                placeholder={gt`Search facts`}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </InputGroup>
          </div>
        ) : null}
        {facts.error !== null ? (
          <p role="alert" className="px-4 py-3 text-sm text-destructive">
            {facts.error}
          </p>
        ) : groups === null ? (
          <div className="px-4 py-3">
            <SettingsLoadingNotice />
          </div>
        ) : nothingActive ? (
          searching ? (
            <p role="status" className="px-4 py-6 text-center text-sm text-muted-foreground">
              <T>No matching facts.</T>
            </p>
          ) : (
            <PageEmptyState
              icon={<BrainIcon />}
              title={gt`Nothing saved yet`}
              description={gt`Ask an agent to remember something, or add a fact.`}
              className="py-10"
            />
          )
        ) : (
          [
            ...(groups.global.length > 0 ? [{ projectId: null, facts: groups.global }] : []),
            ...groups.projects,
          ].map((group) => (
            <MemoryFactGroup
              key={group.projectId ?? GLOBAL}
              environmentId={environmentId}
              projectId={group.projectId}
              title={projectName(group.projectId)}
              facts={group.facts}
              row={row}
            />
          ))
        )}
      </SettingsSection>
      <MemoryTimelineSection
        key={projectId}
        environmentId={environmentId}
        projectId={projectId}
        projectName={projectName(projectId)}
      />
      <MemoryPreviewSection environmentId={environmentId} projectId={projectId} />
      {groups !== null && groups.inactive.length > 0 ? (
        <FoldedSettingsSection
          id="memory-archived"
          title={gt`Archived and replaced`}
          summary={String(groups.inactive.length)}
        >
          {groups.inactive.map((fact) => row(fact, { projectName: projectName(fact.projectId) }))}
        </FoldedSettingsSection>
      ) : null}
      {groups !== null && groups.removed.length > 0 ? (
        <FoldedSettingsSection
          id="memory-removed-projects"
          title={gt`Removed projects`}
          summary={gt`No thread uses these facts any more.`}
        >
          {groups.removed.flatMap((project) =>
            project.facts.map((fact) => row(fact, { projectName: projectName(fact.projectId) })),
          )}
        </FoldedSettingsSection>
      ) : null}
      {dialog === null ? null : dialog.kind === "delete" ? (
        <DeleteFactDialog
          environmentId={environmentId}
          fact={dialog.fact}
          onClose={() => setDialog(null)}
        />
      ) : (
        <FactEditorDialog
          environmentId={environmentId}
          fact={dialog.kind === "edit" ? dialog.fact : null}
          initialProjectId={projectId}
          projects={projects}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}

function MemoryFactGroup({
  environmentId,
  projectId,
  title,
  facts,
  row,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly title: string;
  readonly facts: ReadonlyArray<MemoryFact>;
  readonly row: (fact: MemoryFact, extra: { searchOnly: boolean }) => ReactNode;
}) {
  const preview = useEnvironmentQuery(
    serverEnvironment.memoryPreview({ environmentId, input: { projectId } }),
  ).data;
  return (
    <div className="divide-y divide-border/50">
      <h3
        dir={textDirection(title)}
        className="px-3 pt-3 pb-1.5 text-xs font-medium text-muted-foreground sm:px-4"
      >
        {title}
      </h3>
      {facts.map((fact) =>
        row(fact, { searchOnly: preview !== null && !preview.factIds.includes(fact.id) }),
      )}
    </div>
  );
}

function MemoryFactRow({
  environmentId,
  fact,
  canOperate,
  searchOnly = false,
  projectName,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly fact: MemoryFact;
  readonly canOperate: boolean;
  readonly searchOnly?: boolean;
  /** Set where rows of several projects share a list. */
  readonly projectName?: string;
  readonly onOpen: (kind: "edit" | "delete") => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const save = useAtomCommand(serverEnvironment.saveMemoryFact, { reportFailure: false });
  const setArchived = useAtomCommand(serverEnvironment.setMemoryFactArchived, {
    reportFailure: false,
  });
  const act = async (action: "pin" | "archive") => {
    if (busy) return;
    setBusy(true);
    const { id, text, pinned, status } = fact;
    const result =
      action === "pin"
        ? await save({
            environmentId,
            // The text is already saved, so its secret check is behind it.
            input: { id, text, projectId: fact.projectId, pinned: !pinned, allowSecret: true },
          })
        : await setArchived({ environmentId, input: { id, archived: status === "active" } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const messages = await getMessages();
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update the fact`,
          description: messages(REASON_MESSAGES[failureReason(result)]),
        }),
      );
    }
  };
  const itemClassName = "pointer-coarse:min-h-11";
  return (
    <div className="flex items-start gap-3 px-3 py-3 sm:px-4">
      <div className="min-w-0 flex-1 space-y-1">
        <p dir="auto" className="text-sm text-foreground wrap-anywhere">
          {fact.text}
        </p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {fact.pinned ? (
            <PinIcon role="img" aria-label={gt`Pinned`} className="size-3 shrink-0" />
          ) : null}
          <span className="font-mono">{fact.id}</span>
          {projectName === undefined ? null : <bdi>{projectName}</bdi>}
          <span>
            <RelativeTime timestamp={fact.updatedAt} />
          </span>
          {fact.sourceThreadId === null ? null : (
            <SettingsThreadLink
              environmentId={environmentId}
              reference={{ threadId: fact.sourceThreadId }}
            />
          )}
          {searchOnly ? (
            <Badge
              variant="outline"
              title={gt`The note for new threads is full. Agents still find this fact by searching.`}
            >
              <T>Search only</T>
            </Badge>
          ) : null}
          {fact.supersededBy === null ? null : (
            <span>
              <T>
                Replaced by <Var>{fact.supersededBy}</Var>
              </T>
            </span>
          )}
          {fact.archiveReason === null ? null : <bdi>{fact.archiveReason}</bdi>}
        </div>
      </div>
      {canOperate ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={busy}
                aria-label={gt`Actions for ${{ fact: fact.id }}`}
              />
            }
          >
            <MoreHorizontalIcon className="size-4" />
          </MenuTrigger>
          <MenuPopup align="end">
            {fact.status === "active" ? (
              <>
                <MenuItem className={itemClassName} onClick={() => onOpen("edit")}>
                  <PencilIcon />
                  <T>Edit</T>
                </MenuItem>
                <MenuItem className={itemClassName} onClick={() => void act("pin")}>
                  {fact.pinned ? <PinOffIcon /> : <PinIcon />}
                  {fact.pinned ? gt`Unpin` : gt`Pin`}
                </MenuItem>
              </>
            ) : null}
            {fact.status === "superseded" ? null : (
              <>
                <MenuItem className={itemClassName} onClick={() => void act("archive")}>
                  {fact.status === "active" ? <ArchiveIcon /> : <ArchiveRestoreIcon />}
                  {fact.status === "active" ? gt`Archive` : gt`Restore`}
                </MenuItem>
                <MenuSeparator />
              </>
            )}
            <MenuItem
              variant="destructive"
              className={itemClassName}
              onClick={() => onOpen("delete")}
            >
              <Trash2Icon />
              <T context="verb, delete the saved fact">Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}

function MemoryPreviewSection({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const off = useScopedSettings((settings) => settings.agentMemory === "off");
  const preview = useEnvironmentQuery(
    serverEnvironment.memoryPreview({ environmentId, input: { projectId } }),
  );
  const block = preview.data?.block ?? null;
  return (
    <FoldedSettingsSection
      id="memory-preview"
      title={gt`Preview`}
      summary={
        off
          ? gt`Nothing, memory is off`
          : block === null
            ? null
            : gt`${{ used: byteLength(block).toLocaleString(locale) }} / ${{ limit: MEMORY_BLOCK_MAX_BYTES.toLocaleString(locale) }} bytes`
      }
    >
      <div className="space-y-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
        {off ? (
          <p>
            <T>New threads here start without a note, and their agents cannot save or search.</T>
          </p>
        ) : preview.error !== null ? (
          <p role="alert" className="text-destructive">
            {preview.error}
          </p>
        ) : block === null ? (
          <SettingsLoadingNotice />
        ) : (
          <>
            {projectId === null ? (
              <p>
                <T>Global facts only. Choose a project at the top to see its note.</T>
              </p>
            ) : null}
            <pre className="font-mono text-foreground whitespace-pre-wrap wrap-anywhere">
              {block}
            </pre>
          </>
        )}
      </div>
    </FoldedSettingsSection>
  );
}

function FactEditorDialog({
  environmentId,
  fact,
  initialProjectId,
  projects,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly fact: MemoryFact | null;
  readonly initialProjectId: ProjectId | null;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const save = useAtomCommand(serverEnvironment.saveMemoryFact, { reportFailure: false });
  const [text, setText] = useState(fact?.text ?? "");
  const [home, setHome] = useState<ProjectId | null>(
    fact === null ? initialProjectId : fact.projectId,
  );
  const [pinned, setPinned] = useState(fact?.pinned ?? false);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<MemoryRequestError["reason"] | null>(null);
  const line = singleLine(text);
  const bytes = byteLength(line);
  const tooLong = bytes > MEMORY_FACT_MAX_BYTES;
  const ready = bytes > 0 && !tooLong && !saving;

  const submit = async () => {
    if (!ready) return;
    setSaving(true);
    const result = await save({
      environmentId,
      input: {
        ...(fact === null ? {} : { id: fact.id }),
        projectId: home,
        text: line,
        pinned,
        allowSecret: refused === "secret" || line === fact?.text,
      },
    });
    setSaving(false);
    if (result._tag === "Success") return onClose();
    if (!isAtomCommandInterrupted(result)) setRefused(failureReason(result));
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{fact === null ? gt`Add fact` : gt`Edit ${{ fact: fact.id }}`}</DialogTitle>
          <DialogDescription>
            <T>One short line that stays true, such as a preference or a decision.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="memory-fact-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="memory-fact-text">
                <T>Fact</T>
              </Label>
              <Textarea
                id="memory-fact-text"
                rows={3}
                autoFocus
                value={text}
                aria-invalid={tooLong}
                aria-describedby="memory-fact-size"
                onChange={(event) => {
                  setText(event.currentTarget.value);
                  setRefused(null);
                }}
              />
              <p
                id="memory-fact-size"
                className={tooLong ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
              >
                {gt`${{ used: bytes }} / ${{ limit: MEMORY_FACT_MAX_BYTES }} bytes`}
              </p>
            </div>
            <div className="grid gap-1.5">
              <Label id="memory-fact-home">
                <T>Used in</T>
              </Label>
              <Select
                value={home ?? GLOBAL}
                onValueChange={(value) => {
                  setHome(projects.find((project) => project.id === value)?.id ?? null);
                  setRefused(null);
                }}
              >
                <SelectTrigger size="sm" aria-labelledby="memory-fact-home">
                  <SelectValue>
                    {home === null
                      ? gt`Global (every project)`
                      : (projects.find((project) => project.id === home)?.title ??
                        gt`Unnamed project`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={GLOBAL}>
                    <T>Global (every project)</T>
                  </SelectItem>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      <span className="block truncate" dir={textDirection(project.title)}>
                        {project.title}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <label className="flex cursor-pointer items-start gap-3">
              <Checkbox
                className="mt-0.5"
                checked={pinned}
                onCheckedChange={(checked) => setPinned(checked === true)}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">
                  <T>Pin</T>
                </span>
                <span className="block text-xs text-muted-foreground">
                  <T>Pinned facts get into the note first when it is full.</T>
                </span>
              </span>
            </label>
            {refused === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {messages(REASON_MESSAGES[refused])}{" "}
                {refused === "secret" ? (
                  <T>Facts are sent to every provider you use. Save it only if that is fine.</T>
                ) : null}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="memory-fact-form" disabled={!ready}>
            {refused === "secret" ? gt`Save anyway` : gt`Save fact`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DeleteFactDialog({
  environmentId,
  fact,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly fact: MemoryFact;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const remove = useAtomCommand(serverEnvironment.deleteMemoryFact, { reportFailure: false });
  const [removeFromOpenThreads, setRemoveFromOpenThreads] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [refused, setRefused] = useState<MemoryRequestError["reason"] | null>(null);
  const confirm = async () => {
    setDeleting(true);
    const result = await remove({ environmentId, input: { id: fact.id, removeFromOpenThreads } });
    setDeleting(false);
    if (result._tag === "Success") return onClose();
    if (!isAtomCommandInterrupted(result)) setRefused(failureReason(result));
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
            <T>
              Delete <Var>{fact.id}</Var>?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              This also deletes the older versions it replaced, and cannot be undone. Text already
              sent to a provider cannot be recalled, so if this is a secret, change the secret.
            </T>
          </AlertDialogDescription>
          <label className="mt-2 flex cursor-pointer items-start gap-3 text-left">
            <Checkbox
              className="mt-0.5"
              checked={removeFromOpenThreads}
              disabled={deleting}
              onCheckedChange={(checked) => setRemoveFromOpenThreads(checked === true)}
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground">
                <T>Remove from open threads too</T>
              </span>
              <span className="block text-xs text-muted-foreground">
                <T>
                  Threads whose note has it reload once on their next message. Droid sessions keep
                  the text they started with.
                </T>
              </span>
            </span>
          </label>
          {refused === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {messages(REASON_MESSAGES[refused])}
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
            <T>Delete fact</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
