import type { LinkPreview } from "@t3tools/contracts/linkPreview";
import {
  foldSearchQuery,
  rankSearchGroups,
  scoreSearchTerms,
  scoreThreadSearch,
} from "@t3tools/shared/paletteSearch";
import { mSource, msg, type M } from "gt-i18n";

import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "./state/attachments.ts";
import {
  filterSearchableThreads,
  type ThreadSearchShell,
  threadSearchSubject,
} from "./state/threadSearch.ts";
import { sortThreads, type ThreadSortInput } from "./state/threadSort.ts";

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

const LINK = /\bhttps?:\/\/[^\s<>"]+/i;

/** The first web link in shared text, without the punctuation a sentence puts after it. */
export function sharedLink(text: string): string | null {
  let link = LINK.exec(text)?.[0].replace(/[.,;:!?'’”…]+$/, "");
  if (link === undefined) return null;
  // "(see https://example.com/a)" ends the parenthesis; "/Bread_(food)" ends the address.
  while (link.endsWith(")") && !link.includes("(")) link = link.slice(0, -1);
  return URL.canParse(link) ? link : null;
}

/**
 * The message a share becomes: the person's own words, then the shared text with what the linked
 * page says about itself quoted under the link. The heading tells the agent whose words those are.
 */
export function incomingShareMessage(
  input: {
    readonly message: string;
    readonly sharedText: string;
    readonly preview: LinkPreview | null;
  },
  m: M = mSource,
): string {
  const { preview, sharedText } = input;
  const link = preview === null ? null : sharedLink(sharedText);
  const heading = [preview?.title, preview?.siteName].filter(Boolean).join(" · ");
  const details = [heading, preview?.description].filter(Boolean).join("\n>\n> ");
  let body = sharedText;
  if (link !== null && details !== "") {
    const lineEnd = sharedText.indexOf("\n", sharedText.indexOf(link) + link.length);
    const at = lineEnd === -1 ? sharedText.length : lineEnd;
    body = [
      sharedText.slice(0, at),
      `${m(msg("From the linked page:"))}\n> ${details}`,
      sharedText.slice(at).trim(),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [input.message.trim(), body].filter(Boolean).join("\n\n");
}

const DESTINATION_LIMIT = 20;

export type IncomingShareDestinations<T, P> = ReadonlyArray<
  | { readonly kind: "threads"; readonly items: ReadonlyArray<T> }
  | { readonly kind: "projects"; readonly items: ReadonlyArray<P> }
>;

/**
 * Where a share can go. Without a query: the threads written in last, then the projects in the order
 * given. With one: matching threads and projects, the better matching group first, ranked as the
 * command palette ranks them.
 */
export function searchIncomingShareDestinations<
  T extends ThreadSearchShell &
    ThreadSortInput &
    Parameters<typeof filterSearchableThreads>[0][number],
  P extends { readonly title: string },
>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly projects: ReadonlyArray<P>;
  readonly projectTitle: (thread: T) => string | null;
  readonly query: string;
  readonly now: number;
}): IncomingShareDestinations<T, P> {
  const threads = filterSearchableThreads(input.threads);
  const query = foldSearchQuery(input.query);
  const sections = (groups: IncomingShareDestinations<T, P>) =>
    groups.filter(({ items }) => items.length > 0);
  if (query === "") {
    return sections([
      { kind: "threads", items: sortThreads(threads, "updated_at").slice(0, DESTINATION_LIMIT) },
      { kind: "projects", items: input.projects.slice(0, DESTINATION_LIMIT) },
    ]);
  }
  type Destination =
    | { readonly kind: "threads"; readonly value: T }
    | { readonly kind: "projects"; readonly value: P };
  const ranked = rankSearchGroups(
    [
      {
        group: "threads",
        items: threads.map((value): Destination => ({ kind: "threads", value })),
        limit: DESTINATION_LIMIT,
      },
      {
        group: "projects",
        items: input.projects.map((value): Destination => ({ kind: "projects", value })),
        limit: DESTINATION_LIMIT,
      },
    ],
    (destination, options) =>
      destination.kind === "threads"
        ? scoreThreadSearch(
            query,
            threadSearchSubject(destination.value, input.projectTitle(destination.value)),
            input.now,
            options,
          )
        : scoreSearchTerms(query, [destination.value.title], options),
  ).map(({ ranked }) => ranked.map(({ item }) => item));
  return ranked.flatMap((items): IncomingShareDestinations<T, P> => {
    const threads = items.flatMap((item) => (item.kind === "threads" ? [item.value] : []));
    return threads.length > 0
      ? [{ kind: "threads", items: threads }]
      : [
          {
            kind: "projects",
            items: items.flatMap((item) => (item.kind === "projects" ? [item.value] : [])),
          },
        ];
  });
}

/**
 * Why a share must stop in the composer instead of being sent from the share screen, or null.
 * `sharedTextLeads` is true without a message of the person's own in front.
 */
export function incomingShareSendBlock(input: {
  readonly hasDraft: boolean;
  readonly waitsOnUser: boolean;
  readonly sharedTextLeads: boolean;
  readonly sharedText: string;
}): "draft" | "waiting" | "command" | null {
  // Sending would include the draft, or lose it.
  if (input.hasDraft) return "draft";
  // A message answers an open question and declines an open approval.
  if (input.waitsOnUser) return "waiting";
  // Another app's text must not run a slash command.
  return input.sharedTextLeads && input.sharedText.startsWith("/") ? "command" : null;
}
