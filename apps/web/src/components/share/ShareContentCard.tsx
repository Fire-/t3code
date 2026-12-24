import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { LinkPreview } from "@t3tools/contracts/linkPreview";
import type { LinkedPrompt } from "@t3tools/shared/promptLinks";
import { useGT, useMessages } from "gt-react";
import { FileIcon, ImageIcon } from "lucide-react";
import { useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import type { SharedFile } from "~/sharing/shareDraft";

import { ComposerImageThumbnail } from "../chat/ComposerImageThumbnail";
import { hiddenCharactersMessage } from "../promptLinks/linkedPrompt";
import { Skeleton } from "../ui/skeleton";

function LinkCard({
  link,
  preview,
  loading,
}: {
  readonly link: string;
  readonly preview: LinkPreview | null;
  readonly loading: boolean;
}) {
  const gt = useGT();
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const site = preview?.siteName ?? new URL(link).hostname;
  const image = preview?.imageUrl ?? null;
  if (loading) {
    return (
      <div role="status" aria-label={gt`Loading link preview`} className="flex gap-3">
        <Skeleton className="size-16 shrink-0" />
        <div className="flex flex-1 flex-col justify-center gap-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-4 w-full" />
        </div>
      </div>
    );
  }
  if (preview === null || (preview.title === null && preview.description === null)) return null;
  return (
    <div className="flex gap-3">
      {image !== null && failedImage !== image ? (
        <img
          src={image}
          alt=""
          referrerPolicy="no-referrer"
          className="size-16 shrink-0 rounded-md bg-muted object-cover"
          onError={() => setFailedImage(image)}
        />
      ) : null}
      <div className="min-w-0 flex-1">
        <p dir="auto" className="truncate text-muted-foreground text-xs">
          {site}
        </p>
        <p dir="auto" className="line-clamp-2 font-medium text-sm wrap-anywhere">
          {preview.title}
        </p>
        <p dir="auto" className="line-clamp-2 text-muted-foreground text-xs wrap-anywhere">
          {preview.description}
        </p>
      </div>
    </div>
  );
}

function FileRow({ shared }: { readonly shared: SharedFile }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const { file, kind, rejection } = shared;
  return (
    <li className="flex items-center gap-3">
      <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-icon-muted">
        {kind === "image" && rejection === null ? (
          <ComposerImageThumbnail
            file={file}
            alt=""
            className="size-10 object-cover"
            fallback={<ImageIcon aria-hidden className="size-4" />}
          />
        ) : (
          <FileIcon aria-hidden className="size-4" />
        )}
      </span>
      <span className="min-w-0 flex-1 text-sm">
        <span dir="auto" className="block truncate">
          {file.name}
        </span>
        {rejection === null ? (
          <span className="block text-muted-foreground text-xs">
            {formatAttachmentSize(file.size, m, locale)}
          </span>
        ) : (
          <span className="block text-destructive-foreground text-xs wrap-anywhere">
            {rejection}
          </span>
        )}
      </span>
    </li>
  );
}

/** What another app shared, in full, before anything is sent. */
export function ShareContentCard({
  prompt,
  files,
  link,
  preview,
  previewLoading,
}: {
  readonly prompt: LinkedPrompt;
  readonly files: ReadonlyArray<SharedFile>;
  readonly link: string | null;
  readonly preview: LinkPreview | null;
  readonly previewLoading: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { hiddenCharacters, text } = prompt;
  return (
    <section
      aria-label={gt`Shared content`}
      className="flex max-h-56 shrink-0 flex-col gap-3 overflow-y-auto rounded-lg border border-border p-3"
    >
      {link === null ? null : <LinkCard link={link} preview={preview} loading={previewLoading} />}
      {text === "" ? null : (
        <p dir="auto" className="text-sm whitespace-pre-wrap wrap-anywhere">
          {text}
        </p>
      )}
      {hiddenCharacters === 0 ? null : (
        <p className="text-warning-foreground text-xs">
          {hiddenCharactersMessage(hiddenCharacters, m)}
        </p>
      )}
      {files.length === 0 ? null : (
        <ul aria-label={gt`Shared files`} className="flex flex-col gap-2">
          {files.map((shared, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- a share's files never reorder and can repeat a name
            <FileRow key={index} shared={shared} />
          ))}
        </ul>
      )}
    </section>
  );
}
