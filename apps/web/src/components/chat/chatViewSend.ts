import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  imageOriginalOf,
} from "@t3tools/contracts/chatAttachment";
import type {
  EnvironmentContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
} from "@t3tools/client-runtime/errors";
import * as Atom from "effect/reactivity/Atom";
import { type M, getMessages, msg, plural, part } from "gt-react";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import {
  getUploadedAttachments,
  readAttachmentUpload,
  getUploadedOriginals,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "../../lib/attachmentUploadState";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { type ChatMessage } from "../../types";
import { randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newThreadId } from "~/lib/utils";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  terminalContextDedupKey,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import {
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  cloneComposerImageForRetry,
  type ComposerSendSnapshot,
  readFileAsDataUrl,
  prepareRevertedMessageAttachments,
  waitForRevertedMessage,
} from "../ChatView.logic";
import { readPreparedConnection } from "../../state/session";
import { recallComposerMessage } from "./composerPromptHistory";
import { restoreDraftAttachments } from "./restoreDraftAttachments";
import { composeRestoredPrompt } from "./failedSendRestore.logic";
import {
  asKnownContextRecord,
  fileContextReference,
  imageContextReference,
  isResponseContextRecord,
  previewAnnotationContextId,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";

// Kept per route so a send in flight, and the multiple-model selections, survive
// ChatView remounting while the user navigates.
export const draftFanoutSelectionsAtom = Atom.family((_routeKey: string) =>
  Atom.make<ReadonlyArray<ModelSelection> | null>(null).pipe(Atom.keepAlive),
);
const draftSendStateByRouteKey = new Map<
  string,
  {
    readonly sendInFlight: { current: boolean };
    readonly uncertainSubmissions: { current: Map<string, ThreadId> };
  }
>();
export function draftSendState(routeKey: string) {
  let state = draftSendStateByRouteKey.get(routeKey);
  if (!state) {
    state = { sendInFlight: { current: false }, uncertainSubmissions: { current: new Map() } };
    draftSendStateByRouteKey.set(routeKey, state);
  }
  return state;
}

/**
 * Starts one thread of a multiple-model send. A request that may have
 * reached the server before failing is remembered by `retryKey`, so sending
 * again cannot silently create a duplicate thread; its failure toast offers
 * to open that thread or to allow the retry.
 */
export async function startFanoutThread(input: {
  readonly retryKey: string;
  readonly model: string;
  readonly uncertainSubmissions: Map<string, ThreadId>;
  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openThread: (threadId: ThreadId) => void;
}): Promise<boolean> {
  const m = await getMessages();
  const { retryKey, uncertainSubmissions } = input;
  const uncertainThreadId = uncertainSubmissions.get(retryKey);
  const targetThreadId = uncertainThreadId ?? newThreadId();
  let requestMayHaveStarted = false;
  try {
    if (uncertainThreadId) {
      throw new Error(
        m(
          msg(
            "The previous request may have started. Open its thread to check before sending again.",
          ),
        ),
      );
    }
    requestMayHaveStarted = true;
    const result = await input.start(targetThreadId);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (wasBootstrapThreadDeleted(error) || wasBootstrapThreadNotCreated(error)) {
        requestMayHaveStarted = false;
      }
      throw error;
    }
    return true;
  } catch (error) {
    if (requestMayHaveStarted && !uncertainSubmissions.has(retryKey)) {
      uncertainSubmissions.set(retryKey, targetThreadId);
    }
    const retainedThreadId = uncertainSubmissions.get(retryKey);
    const failureToastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg`Could not start ${{ model: input.model }}`),
        description: error instanceof Error ? error.message : m(msg("Failed to send message.")),
        ...(retainedThreadId
          ? {
              timeout: 0,
              data: {
                secondaryActionProps: {
                  children: m(msg("Allow retry")),
                  onClick: () => {
                    void readLocalApi()
                      ?.dialogs.confirm(
                        m(
                          msg(
                            "The previous request may already be running. Check its thread first. Allow another send that could create a duplicate thread?",
                          ),
                        ),
                      )
                      .then(
                        (confirmed) => {
                          if (
                            confirmed &&
                            uncertainSubmissions.get(retryKey) === retainedThreadId
                          ) {
                            uncertainSubmissions.delete(retryKey);
                            toastManager.close(failureToastId);
                          }
                        },
                        () => undefined,
                      );
                  },
                },
              },
              actionProps: {
                children: m(msg("Open thread")),
                onClick: () => input.openThread(retainedThreadId),
              },
            }
          : {}),
      }),
    );
    return false;
  }
}

/**
 * Reverts the thread to before `message` and restores it, then each `followingMessages` entry
 * `afterRevert` took off the queue, into the draft: after it ("append") or before it ("prepend").
 * Returns the new prompt or the error to show; on error the draft is untouched.
 */
export async function rewindToMessage(input: {
  readonly message: ChatMessage;
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly checkpoint: ReturnType<typeof findRevertCheckpoint>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly composerHasPendingAttachments: boolean;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
  readonly revertThreadCheckpoint: (value: {
    environmentId: EnvironmentId;
    input: {
      commandId: CommandId;
      threadId: ThreadId;
      turnCount: number;
      restoreFiles: boolean;
      checkpointId?: string;
      scopeId?: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly placement?: "append" | "prepend";
  readonly followingMessages?: ReadonlyArray<ChatMessage>;
  readonly afterRevert?: () => Promise<ReadonlySet<ChatMessage["id"]>>;
}): Promise<
  | { readonly error: string; readonly prompt?: never; readonly restoredFollowing?: never }
  | { readonly error: null; readonly prompt: string; readonly restoredFollowing: number }
> {
  const m = await getMessages();
  const { message, environmentId, draftTarget } = input;
  const followingMessages = input.followingMessages ?? [];
  try {
    if (input.composerHasPendingAttachments) {
      throw new Error(m(msg("Wait for attachments to finish preparing before rewinding.")));
    }
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error(m(msg("The environment is not connected.")));
    const filesByMessage = await Promise.all(
      [message, ...followingMessages].map((entry) =>
        prepareRevertedMessageAttachments({
          message: entry,
          environmentId,
          httpBaseUrl: connection.httpBaseUrl,
          createAssetUrl: input.createAssetUrl,
        }),
      ),
    );
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(draftTarget);
    if (
      (draft?.images.length ?? 0) +
        (draft?.files.length ?? 0) +
        filesByMessage.reduce((count, files) => count + files.length, 0) >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      throw new Error(
        m(msg("Make room for this message's attachments in the composer before rewinding.")),
      );
    }
    const commandId = CommandId.make(randomUUID());
    const unrestored = await waitForRevertedMessage(
      input.routeThreadRef,
      input.turnCount,
      commandId,
      async () => {
        const result = await input.revertThreadCheckpoint({
          environmentId,
          input: {
            commandId,
            threadId: input.threadId,
            turnCount: input.turnCount,
            restoreFiles: input.restoreFiles,
            ...(input.checkpoint === undefined
              ? {}
              : { checkpointId: input.checkpoint.id, scopeId: input.checkpoint.scopeId }),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
    );
    if (unrestored.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(msg("Some repositories were not rewound")),
        description: m(
          msg`${plural(
            { count: unrestored.length },
            {
              one: part`${{ repositories: unrestored.join(", ") }} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.`,
              other: part`${{ repositories: unrestored.join(", ") }} had no snapshot from before these turns, so they keep the changes. Check the uncommitted changes there.`,
            },
          )}`,
        ),
      });
    }
    const keptFollowing =
      followingMessages.length === 0 || input.afterRevert === undefined
        ? new Set<ChatMessage["id"]>()
        : await input.afterRevert();
    const restoring = [message, ...followingMessages].flatMap((entry, index) =>
      index === 0 || keptFollowing.has(entry.id)
        ? [{ message: entry, files: filesByMessage[index] ?? [] }]
        : [],
    );
    const live = useComposerDraftStore.getState();
    // Page annotations go back as drafts; the store replaces by id, so a held id gets a fresh one.
    const heldAnnotations = live.getComposerDraft(draftTarget)?.previewAnnotations ?? [];
    const previewAnnotations: ReturnType<typeof previewAnnotationFromRecord>[] = [];
    const images: ComposerImageAttachment[] = [];
    const restoredFiles: ComposerFileAttachment[] = [];
    const terminalContexts: TerminalContextDraft[] = [];
    const reviewComments: ReviewCommentContext[] = [];
    const threadContexts: ThreadContextRecord[] = [];
    const environmentContexts: EnvironmentContextRecord[] = [];
    const restoredPrompts: string[] = [];
    const heldTerminalContexts = live.getComposerDraft(draftTarget)?.terminalContexts ?? [];
    const heldReviewComments = live.getComposerDraft(draftTarget)?.reviewComments ?? [];
    for (const { message: entry, files } of restoring) {
      const records = entry.context?.records ?? [];
      const annotationChips = new Map<string, string>();
      const annotationIdByScreenshot = new Map<string, string>();
      const messageAnnotations = records.flatMap((candidate) => {
        const record = asKnownContextRecord(candidate);
        if (record?.kind !== "preview-annotation") return [];
        const imported = previewAnnotationFromRecord(record);
        const restored = [...heldAnnotations, ...previewAnnotations].some(
          (held) => held.id === imported.id,
        )
          ? { ...imported, id: randomUUID() }
          : imported;
        annotationChips.set(
          record.contextId,
          formatInlineContextReference(previewAnnotationContextReference(restored)),
        );
        const screenshot = records.find((other) => other.contextId === record.screenshotContextId);
        if (screenshot && "attachmentId" in screenshot) {
          annotationIdByScreenshot.set(screenshot.attachmentId, restored.id);
        }
        return [restored];
      });
      const chipsByAttachmentId = new Map<string, string>();
      const keptOriginals = new Map<string, File>();
      files.forEach((file, index) => {
        const sent = entry.attachments?.[index];
        const originalOf = sent && imageOriginalOf(sent);
        if (originalOf) keptOriginals.set(originalOf, file);
      });
      files.forEach((file, index) => {
        const sent = entry.attachments?.[index];
        // A kept original goes back inside its image, not as a file chip of its own.
        if (sent && keptOriginals.has(imageOriginalOf(sent) ?? "")) return;
        const attachment = {
          // An annotation finds its screenshot by sharing its id.
          id: annotationIdByScreenshot.get(entry.attachments?.[index]?.id ?? "") ?? randomUUID(),
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
        };
        const original = entry.attachments?.[index];
        let reference;
        if (original?.type === "image") {
          const image = {
            ...attachment,
            type: "image" as const,
            previewUrl: URL.createObjectURL(file),
            ...(keptOriginals.has(original.id)
              ? { original: keptOriginals.get(original.id)! }
              : {}),
          };
          images.push(image);
          reference = imageContextReference(image);
        } else {
          const restoredFile = { ...attachment, type: "file" as const };
          restoredFiles.push(restoredFile);
          reference = fileContextReference(restoredFile);
        }
        if (original) chipsByAttachmentId.set(original.id, formatInlineContextReference(reference));
      });
      // The sent text names attachments by their old chip ids; point those chips at the copies.
      const attachmentChips = new Map([
        ...annotationChips,
        ...records.flatMap((record) => {
          const chip =
            (record.kind === "image" || record.kind === "file") && "attachmentId" in record
              ? chipsByAttachmentId.get(record.attachmentId)
              : undefined;
          return chip === undefined ? [] : [[record.contextId, chip] as const];
        }),
      ]);
      // Terminal excerpts go back as drafts; one the draft already holds keeps its chip.
      const messageTerminalContexts: TerminalContextDraft[] = [];
      for (const candidate of entry.context?.records ?? []) {
        const record = asKnownContextRecord(candidate);
        if (record?.kind !== "terminal") continue;
        const held = [...heldTerminalContexts, ...terminalContexts, ...messageTerminalContexts];
        const imported = terminalContextDraftFromRecord(record, input.threadId);
        const kept = held.find(
          (held) => terminalContextDedupKey(held) === terminalContextDedupKey(imported),
        );
        const restored =
          kept ??
          (held.some((held) => held.id === imported.id)
            ? { ...imported, id: randomUUID() }
            : imported);
        if (!kept) messageTerminalContexts.push(restored);
        attachmentChips.set(
          record.contextId,
          formatInlineContextReference(terminalContextReference(restored)),
        );
      }
      // Diff comments go back as drafts; the store replaces by id, so a held id gets a fresh one.
      const messageReviewComments: ReviewCommentContext[] = [];
      for (const candidate of entry.context?.records ?? []) {
        const record = asKnownContextRecord(candidate);
        if (record?.kind !== "review-comment") continue;
        const imported = reviewCommentFromRecord(record);
        const restored = [...heldReviewComments, ...reviewComments, ...messageReviewComments].some(
          (held) => held.id === imported.id,
        )
          ? { ...imported, id: randomUUID() }
          : imported;
        messageReviewComments.push(restored);
        attachmentChips.set(
          record.contextId,
          formatInlineContextReference(reviewCommentContextReference(restored)),
        );
      }
      const { prompt: restoredPrompt, mentions } = recallComposerMessage(entry, attachmentChips);
      restoredPrompts.push(restoredPrompt);
      threadContexts.push(...mentions.threadContexts);
      environmentContexts.push(...mentions.environmentContexts);
      terminalContexts.push(
        ...messageTerminalContexts.filter((context) =>
          restoredPrompt.includes(terminalContextReference(context).contextId),
        ),
      );
      reviewComments.push(
        ...messageReviewComments.filter((comment) =>
          restoredPrompt.includes(reviewCommentContextId(comment.id)),
        ),
      );
      previewAnnotations.push(
        ...messageAnnotations.filter((annotation) =>
          restoredPrompt.includes(previewAnnotationContextId(annotation.id)),
        ),
      );
    }
    const currentPrompt = live.getComposerDraft(draftTarget)?.prompt ?? "";
    const nextPrompt = composeRestoredPrompt(
      restoredPrompts,
      currentPrompt,
      input.placement ?? "append",
    );
    live.setPrompt(draftTarget, nextPrompt);
    // The restored prompt already carries the chips; these add only their records.
    live.addThreadContexts(draftTarget, threadContexts, { appendReference: false });
    live.addEnvironmentContexts(draftTarget, environmentContexts, { appendReference: false });
    live.addTerminalContexts(draftTarget, terminalContexts, { appendReference: false });
    for (const comment of reviewComments) {
      live.addReviewComment(draftTarget, comment, { appendReference: false });
    }
    for (const annotation of previewAnnotations) {
      live.addPreviewAnnotation(draftTarget, annotation, { appendReference: false });
    }
    // The reply shows above the composer, not in the text. One picked since then wins.
    const reply = restoring
      .flatMap(({ message: entry }) =>
        (entry.context?.records ?? [])
          .filter(isResponseContextRecord)
          .filter((record) => entry.text.includes(record.contextId)),
      )
      .at(0);
    if (reply && !live.getComposerDraft(draftTarget)?.replyTo) {
      live.setReplyTo(draftTarget, reply);
    }
    live.addImages(draftTarget, images, { allowDuplicates: true });
    live.addFiles(draftTarget, restoredFiles, { allowDuplicates: true });
    return { error: null, prompt: nextPrompt, restoredFollowing: restoring.length - 1 };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : m(msg("Failed to revert thread state.")),
    };
  }
}
function withRestored<T>(
  existing: ReadonlyArray<T> | undefined,
  restored: ReadonlyArray<T>,
  key: (item: T) => string,
): T[] {
  const kept = existing ?? [];
  return [...kept, ...restored.filter((item) => !kept.some((other) => key(other) === key(item)))];
}

/**
 * Writes a failed send's composer contents back into its draft, after anything
 * typed since. Returns the restored images, which are fresh copies so their
 * preview URLs outlive the optimistic row that held the originals.
 */
export function restoreComposerDraft(
  draftTarget: ScopedThreadRef | DraftId,
  snapshot: ComposerSendSnapshot,
): ComposerImageAttachment[] {
  const store = useComposerDraftStore.getState();
  const current = store.getComposerDraft(draftTarget);
  const images = snapshot.images.map(cloneComposerImageForRetry);
  store.setPrompt(
    draftTarget,
    current?.prompt.trim() ? `${current.prompt}\n\n${snapshot.draftText}` : snapshot.draftText,
  );
  store.setReplyTo(draftTarget, current?.replyTo ?? snapshot.replyTo);
  restoreDraftAttachments(draftTarget, images, snapshot.files);
  store.setTerminalContexts(
    draftTarget,
    withRestored(current?.terminalContexts, snapshot.terminalContexts, (context) => context.id),
  );
  store.setPreviewAnnotations(
    draftTarget,
    withRestored(current?.previewAnnotations, snapshot.previewAnnotations, (entry) => entry.id),
  );
  store.setReviewComments(
    draftTarget,
    withRestored(current?.reviewComments, snapshot.reviewComments, (comment) => comment.id),
  );
  store.setThreadContexts(
    draftTarget,
    withRestored(current?.threadContexts, snapshot.threadContexts, (record) => record.contextId),
  );
  store.setEnvironmentContexts(
    draftTarget,
    withRestored(
      current?.environmentContexts,
      snapshot.environmentContexts,
      (record) => record.contextId,
    ),
  );
  return images;
}

export interface MultipleModelTarget {
  readonly selection: ModelSelection;
  readonly text: string;
}

/**
 * The thread each selected model starts for a multiple-model send, in
 * selection order, or why that model cannot take the message.
 */
export function resolveMultipleModelTargets(
  input: {
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly messageText: string;
  },
  m: M,
): Array<MultipleModelTarget | { readonly error: string }> {
  const { messageText } = input;
  return input.selections.map((selection) => {
    const provider = input.providerInstanceEntries.find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (!provider?.enabled || !provider.isAvailable || provider.status !== "ready") {
      return { error: m(msg`Provider for ${{ model: selection.model }} is unavailable.`) };
    }
    const providerBlockReason = getAntigravitySendBlockReason(
      provider.snapshot,
      selection.model,
      m,
    );
    if (providerBlockReason) return { error: providerBlockReason };
    const providerState = getComposerProviderState({
      provider: provider.driverKind,
      model: selection.model,
      models: provider.models,
      modelOptions: selection.options,
      promptInjectionState: getComposerPromptInjectionState(messageText),
    });
    return {
      selection: createModelSelection(
        selection.instanceId,
        selection.model,
        providerState.modelOptionsForDispatch,
      ),
      text: formatOutgoingPrompt({
        provider: provider.driverKind,
        model: selection.model,
        models: provider.models,
        effort: providerState.promptEffort,
        text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      }),
    };
  });
}

/**
 * The attachments a turn sends: the server's upload records when it takes uploads, otherwise
 * images inlined as data URLs. Waits for in-flight uploads; rejects when one cannot go out.
 */
export function prepareTurnAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly usesAttachmentUploads: boolean;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const { environmentId, usesAttachmentUploads, draftTarget } = input;
  const turnAttachments = Promise.all(
    input.attachments.map(async (attachment) => {
      const m = await getMessages();
      if (usesAttachmentUploads) {
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: [attachment],
          draftTarget,
        });
        const uploaded = getUploadedAttachments({ environmentId, images: [attachment] })?.[0];
        if (!uploaded) {
          const failure = m(msg`Attachment '${{ name: attachment.name }}' failed to upload.`);
          const upload = readAttachmentUpload(attachment.id);
          throw new Error(
            upload?.status === "failed"
              ? `${failure} ${attachmentUploadFailureText(upload, m)}`
              : failure,
          );
        }
        return uploaded;
      }
      if (attachment.type !== "image") {
        throw new Error(m(msg("This server does not support file attachments.")));
      }
      return {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        dataUrl: await readFileAsDataUrl(attachment.file),
        ...(attachment.source ? { source: attachment.source } : {}),
      };
    }),
  );
  if (!usesAttachmentUploads) return turnAttachments;
  // Originals go last so each composer attachment keeps its index in the turn's list.
  return turnAttachments.then((attachments) => [
    ...attachments,
    ...getUploadedOriginals({
      environmentId,
      images: input.attachments,
      room: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - attachments.length,
    }),
  ]);
}
