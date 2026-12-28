import {
  incomingShareAttachmentRejection,
  joinSharedText,
} from "@t3tools/client-runtime/incoming-share";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { type LinkedPrompt, sanitizeLinkedPrompt } from "@t3tools/shared/promptLinks";
import { type M, msg } from "gt-react";

import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
  rememberComposerImageSource,
} from "../components/chat/composerAttachmentFiles";
import { serializeComposerImages } from "../components/chat/composerImagePersistence";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  isPreparingComposerImage,
  joinPreparedImagesToDraft,
  removePreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { warnAboutHiddenCharacters } from "../components/promptLinks/linkedPrompt";
import { toastManager } from "../components/ui/toast";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerDraftHasUserContent,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  composerTargetKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { readResizeImageAttachments } from "../hooks/useResizeImageAttachments";
import {
  inheritComposerImageThumbnail,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  prepareImageForAttachment,
} from "../lib/imageCompression";
import { randomUUID } from "../lib/utils";
import type { ReceivedShare } from "./shareInbox";

/** Shared text is untrusted, so hidden characters are removed and counted before anyone sees it. */
export function sharedPrompt(share: ReceivedShare): LinkedPrompt {
  return sanitizeLinkedPrompt(joinSharedText([share.title, share.text, share.url]));
}

export interface SharedFile {
  readonly file: File;
  readonly kind: "image" | "file";
  /** Why the file cannot go into a draft, or null when it can. */
  readonly rejection: string | null;
}

export function checkSharedFiles(
  files: ReadonlyArray<File>,
  maxFileAttachmentBytes: number | null,
  m: M,
  /** How many files the draft already holds. */
  held = 0,
): ReadonlyArray<SharedFile> {
  let accepted = held;
  return files.map((file) => {
    const { name, size: sizeBytes } = file;
    const classified = classifyComposerAttachmentFile(file);
    const kind = classified === "file" ? "file" : "image";
    let rejection: string | null;
    if (sizeBytes === 0) {
      rejection = m(msg`'${{ name }}' is empty or could not be read.`);
    } else if (classified === "unsupported-image") {
      rejection = m(
        msg`'${{ name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
      );
    } else if (kind === "image" && sizeBytes > MAX_COMPRESSIBLE_SOURCE_BYTES) {
      rejection = m(msg`'${{ name }}' is too large to attach, even after compression.`);
    } else {
      rejection = incomingShareAttachmentRejection(
        { type: kind, name, sizeBytes },
        maxFileAttachmentBytes,
        m,
      );
    }
    if (rejection === null && accepted >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      rejection = m(
        msg`'${{ name }}' was skipped because a message holds up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files.`,
      );
    }
    if (rejection === null) accepted += 1;
    return { file, kind, rejection };
  });
}

/**
 * Puts a share into a draft without sending it, below anything already there. Works on the draft
 * because its composer may not be mounted yet and reports only the last file it rejects.
 */
export async function placeShareInDraft(
  target: ComposerThreadTarget,
  prompt: LinkedPrompt,
  files: ReadonlyArray<SharedFile>,
  m: M,
): Promise<{
  /** The whole draft's text. */
  readonly text: string;
  readonly rejections: ReadonlyArray<string>;
  /** Whether the draft already had content. */
  readonly joinedDraft: boolean;
  /** Asks the person to read what was added. */
  readonly announce: () => void;
  /** Settles once the draft keeps everything without the share. */
  readonly stored: Promise<void>;
}> {
  const store = useComposerDraftStore.getState();
  const targetKey = composerTargetKey(target);
  const existing = store.getComposerDraft(target);
  const joinedDraft =
    composerDraftHasUserContent(existing) ||
    hasPendingKeys(targetKey) ||
    countPreparingComposerImages(targetKey) > 0;
  const text = [existing?.prompt.trimEnd(), prompt.text].filter(Boolean).join("\n\n");
  store.setPrompt(target, text);
  const announce = () => {
    warnAboutHiddenCharacters(prompt, m);
    toastManager.add({
      type: "info",
      title: m(msg("Share added to the draft")),
      description: m(msg("Read it before you send.")),
    });
  };
  const rejections = files.flatMap(({ rejection }) => (rejection === null ? [] : [rejection]));
  const accepted = files.filter(({ rejection }) => rejection === null);
  const documents = accepted
    .filter(({ kind }) => kind === "file")
    .map(({ file }): ComposerFileAttachment => {
      const mimeType = composerFileAttachmentMimeType(file);
      return {
        type: "file",
        id: randomUUID(),
        name: file.name.trim() ? file.name : "file",
        mimeType,
        sizeBytes: file.size,
        file: new File([file], file.name, { type: mimeType, lastModified: file.lastModified }),
      };
    });
  store.addFiles(target, documents, { allowDuplicates: true });

  const preparing = accepted
    .filter(({ kind }) => kind === "image")
    .map(({ file }) => ({
      id: randomUUID(),
      name: file.name.trim() ? file.name : "image",
      file: normalizeComposerImageFileMimeType(file),
      hidden: false,
    }));
  // Placeholders show in the strip and hold back a send until the images are ready.
  addPreparingComposerImages(targetKey, preparing);
  const images: ComposerImageAttachment[] = [];
  for (const { id, name, file } of preparing) {
    if (!isPreparingComposerImage(targetKey, id)) continue;
    const result = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize: readResizeImageAttachments(),
    }).catch(() => ({ ok: false, reason: "unreadable" }) as const);
    if (!result.ok) {
      rejections.push(
        result.reason === "unreadable"
          ? m(msg`'${{ name }}' could not be read as an image.`)
          : m(msg`'${{ name }}' is too large to attach, even after compression.`),
      );
      removePreparingComposerImages(targetKey, new Set([id]), { cancelSubmission: true });
      continue;
    }
    await inheritComposerImageThumbnail(file, result.file);
    await readComposerImageBytes(result.file);
    rememberComposerImageSource(file, result.file);
    // Removed from the strip while it was compressing.
    if (!isPreparingComposerImage(targetKey, id)) continue;
    const image: ComposerImageAttachment = {
      type: "image",
      id,
      name: result.file.name.trim() ? result.file.name : name,
      mimeType: result.file.type,
      sizeBytes: result.file.size,
      previewUrl: URL.createObjectURL(result.file),
      file: result.file,
    };
    joinPreparedImagesToDraft(() => store.addImages(target, [image], { allowDuplicates: true }));
    removePreparingComposerImages(targetKey, new Set([id]));
    images.push(image);
  }
  await store.appendPersistedAttachments(target, images, await serializeComposerImages(images, []));
  const attachmentIds = [...documents, ...images].map(({ id }) => id);
  return { text, rejections, joinedDraft, announce, stored: whenDraftKeeps(target, attachmentIds) };
}

/**
 * An attachment outlives the page once its image is in storage or its file is uploaded, and needs
 * nothing once it was sent or removed.
 */
function draftKeepsAttachment(draft: ComposerThreadDraftState | null, id: string): boolean {
  if (draft === null) return true;
  if (draft.images.some((image) => image.id === id)) {
    return (
      draft.persistedAttachments.some((attachment) => attachment.id === id) &&
      !draft.nonPersistedImageIds.includes(id)
    );
  }
  const file = draft.files.find((candidate) => candidate.id === id);
  return file === undefined || file.uploadedAttachmentId !== undefined;
}

async function whenDraftKeeps(
  target: ComposerThreadTarget,
  ids: ReadonlyArray<string>,
): Promise<void> {
  const kept = () => {
    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    return ids.every((id) => draftKeepsAttachment(draft, id));
  };
  if (!kept()) {
    await new Promise<void>((resolve) => {
      const unsubscribe = useComposerDraftStore.subscribe(() => {
        if (!kept()) return;
        unsubscribe();
        resolve();
      });
    });
  }
  // The draft writes itself on a delay; this writes it now, with its text.
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  if (draft) await store.syncPersistedAttachments(target, draft.persistedAttachments);
}
