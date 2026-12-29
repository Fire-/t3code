import type { ProjectIconOverride } from "@t3tools/contracts/project";
import type { ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import type { WebPushArt } from "@t3tools/contracts/webPush";
import { notificationArt } from "@t3tools/shared/notificationArt";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { drawNotificationImages, type NotificationImages } from "../notificationArt";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./settings/ProjectIconPickerDialog";
import { Button } from "./ui/button";
import { DialogFooter, DialogPanel } from "./ui/dialog";
import { toastManager } from "./ui/toast";

export interface ThreadSymbolChange {
  /** Null clears the thread's symbol. */
  readonly symbol: ThreadSymbol | null;
  /** A newly chosen picture to save first, as base64 PNG. */
  readonly pictureData: string | null;
}

type Picture =
  | { readonly kind: "none" }
  | { readonly kind: "saved"; readonly id: string }
  | { readonly kind: "chosen"; readonly dataUrl: string };

const PICTURE_SIZE = 192;
const SYMBOL_KINDS = ["lucide", "monogram"] as const;
const PREVIEW_STATUSES: ReadonlyArray<{
  readonly status: WebPushArt["status"];
  readonly label: string | Msg;
}> = [
  { status: "completed", label: msg({ context: "notification preview" })`Done` },
  { status: "failed", label: msg({ context: "notification preview" })`Failed` },
  { status: "input", label: msg({ context: "notification preview" })`Waiting` },
];

/** A centered square crop, small enough to upload as it is. */
async function pictureDataUrl(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  const side = Math.min(image.width, image.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = PICTURE_SIZE;
  canvas
    .getContext("2d")!
    .drawImage(
      image,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      PICTURE_SIZE,
      PICTURE_SIZE,
    );
  image.close();
  return canvas.toDataURL("image/png");
}

function Preview({ arts }: { readonly arts: ReadonlyArray<WebPushArt> }) {
  const m = useMessages();
  const [images, setImages] = useState<ReadonlyArray<NotificationImages>>([]);
  const key = JSON.stringify(arts);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws on a canvas, which is asynchronous
  useEffect(() => {
    let current = true;
    void Promise.all((JSON.parse(key) as WebPushArt[]).map(drawNotificationImages)).then(
      (drawn) => {
        if (current) setImages(drawn);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [key]);

  return (
    <div className="space-y-2 rounded-xl border bg-muted/40 p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground">
          <T>Status bar</T>
        </span>
        {/* A status bar is dark under either theme, and the badge is white. */}
        <div className="flex gap-4 rounded-lg px-3 py-2" style={{ backgroundColor: "#202124" }}>
          {PREVIEW_STATUSES.map(({ status, label }, index) => (
            <img
              key={status}
              src={images[index]?.badge}
              alt={m(label)}
              data-preview="badge"
              className="size-7"
            />
          ))}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground">
          <T>Notification</T>
        </span>
        <div className="flex gap-2 px-1">
          {PREVIEW_STATUSES.map(({ status, label }, index) => (
            <img
              key={status}
              src={images[index]?.icon}
              alt={m(label)}
              data-preview="icon"
              className="size-11"
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function ThreadSymbolForm({
  title,
  current,
  projectIcon,
  busy,
  onSubmit,
  onCancel,
}: {
  readonly title: string;
  readonly current: ThreadSymbol | null;
  readonly projectIcon: ProjectIconOverride | null;
  readonly busy: boolean;
  readonly onSubmit: (change: ThreadSymbolChange) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const fileInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(() =>
    initialProjectIconDraft(current ?? (projectIcon?.kind === "emoji" ? null : projectIcon), title),
  );
  const [picture, setPicture] = useState<Picture>(() =>
    current?.picture ? { kind: "saved", id: current.picture } : { kind: "none" },
  );

  const icon = projectIconFromDraft(draft);
  const symbol: ThreadSymbol | null =
    icon && icon.kind !== "emoji"
      ? { ...icon, ...(picture.kind === "saved" ? { picture: picture.id } : {}) }
      : null;
  const arts = PREVIEW_STATUSES.map(({ status }): WebPushArt => {
    const art = notificationArt({ status, symbol, projectIcon });
    if (picture.kind !== "chosen" || !symbol) return art;
    return {
      status,
      picture: picture.dataUrl,
      ...(art.color ? { color: art.color } : {}),
      ...(symbol.kind === "monogram" ? { letters: symbol.text } : {}),
    };
  });
  const submit = () => {
    if (!symbol || busy) return;
    onSubmit({
      symbol,
      pictureData:
        picture.kind === "chosen" ? picture.dataUrl.slice(picture.dataUrl.indexOf(",") + 1) : null,
    });
  };
  const choose = (file: File | undefined) => {
    if (!file) return;
    pictureDataUrl(file).then(
      (dataUrl) => setPicture({ kind: "chosen", dataUrl }),
      () =>
        toastManager.add({
          type: "error",
          title: m(msg("That file could not be read as a picture")),
        }),
    );
  };

  return (
    <>
      <DialogPanel>
        <ProjectIconPicker
          kinds={SYMBOL_KINDS}
          draft={draft}
          savedIcon={current?.kind === "lucide" ? current.name : null}
          onDraftChange={setDraft}
          onEnter={submit}
          preview={<Preview arts={arts} />}
        />
        <div className="mt-4 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
              {picture.kind === "none" ? gt`Choose picture` : gt`Change picture`}
            </Button>
            {picture.kind === "none" ? null : (
              <Button variant="ghost" size="sm" onClick={() => setPicture({ kind: "none" })}>
                <T>Remove picture</T>
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              A picture replaces the icon in the notification. The status bar shows the letters, or
              T3.
            </T>
          </p>
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            aria-label={gt`Picture file`}
            className="hidden"
            onChange={(event) => {
              choose(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }}
          />
        </div>
      </DialogPanel>
      <DialogFooter>
        {current ? (
          <Button
            variant="outline"
            className="sm:me-auto"
            disabled={busy}
            onClick={() => onSubmit({ symbol: null, pictureData: null })}
          >
            <T context="verb, remove the chosen notification icon">Clear</T>
          </Button>
        ) : null}
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button disabled={!symbol || busy} onClick={submit}>
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}
