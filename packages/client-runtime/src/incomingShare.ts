import { mSource, msg, type M } from "gt-i18n";

import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "./state/attachments.ts";

/** The project draft a share is on its way into. */
export interface IncomingShareDestination {
  readonly environmentId: string;
  readonly projectId: string;
}

interface SharedAttachment {
  readonly type: "image" | "file";
  readonly name: string;
  readonly sizeBytes: number;
}

/** Senders often repeat the link in several fields, so a repeated value is kept once. */
export function joinSharedText(values: Iterable<string>): string {
  const distinct = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed) distinct.add(trimmed);
  }
  return [...distinct].join("\n\n");
}

/**
 * Why a shared attachment cannot go into a draft, or null when it can. Images always pass here:
 * clients shrink them on the way in. `maxFileAttachmentBytes` is null for a server without files.
 */
export function incomingShareAttachmentRejection(
  attachment: SharedAttachment,
  maxFileAttachmentBytes: number | null,
  m: M = mSource,
): string | null {
  if (attachment.type === "image") return null;
  if (maxFileAttachmentBytes === null) {
    return m(
      msg`'${{ name: attachment.name }}' was skipped because this server does not support files.`,
    );
  }
  const maxBytes = clampFileAttachmentUploadBytes(maxFileAttachmentBytes);
  return attachment.sizeBytes > maxBytes
    ? fileAttachmentTooLargeMessage(attachment.name, maxBytes, m)
    : null;
}

export function selectIncomingShareAttachments<A extends SharedAttachment>(
  input: {
    readonly attachments: ReadonlyArray<A>;
    readonly maxFileAttachmentBytes: number | null;
  },
  m: M = mSource,
): { readonly attachments: ReadonlyArray<A>; readonly warnings: ReadonlyArray<string> } {
  const attachments: A[] = [];
  const warnings: string[] = [];
  for (const attachment of input.attachments) {
    const rejection = incomingShareAttachmentRejection(attachment, input.maxFileAttachmentBytes, m);
    if (rejection === null) attachments.push(attachment);
    else warnings.push(rejection);
  }
  return { attachments, warnings };
}

export type IncomingShareAttachmentSelection<A> =
  | { readonly status: "pending" }
  | {
      readonly status: "ready";
      readonly attachments: ReadonlyArray<A>;
      readonly warnings: ReadonlyArray<string>;
    };

export function selectIncomingShareAttachmentsForServer<A extends SharedAttachment>(
  input: {
    readonly attachments: ReadonlyArray<A>;
    readonly serverConfig: {
      readonly environment: {
        readonly capabilities: {
          readonly fileAttachments?: { readonly maxUploadBytes: number };
        };
      };
    } | null;
  },
  m: M = mSource,
): IncomingShareAttachmentSelection<A> {
  const hasFiles = input.attachments.some((attachment) => attachment.type === "file");
  if (hasFiles && input.serverConfig === null) return { status: "pending" };
  const maxFileAttachmentBytes =
    input.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null;
  return {
    status: "ready",
    ...selectIncomingShareAttachments(
      { attachments: input.attachments, maxFileAttachmentBytes },
      m,
    ),
  };
}
