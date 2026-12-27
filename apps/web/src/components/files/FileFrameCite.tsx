import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  readFrameSelection,
  readFrameTapCite,
  type FrameSelectionReport,
} from "@t3tools/shared/htmlRender";
import { useEffect, useEffectEvent, useRef } from "react";

import type { DraftId } from "~/composerDraftStore";
import { isSelectionRectVisible } from "~/lib/selectionActions";
import { clearFrameSelection, setFrameTapCiteMode } from "./BrowserDocumentFrame";
import {
  FileCiteControls,
  resolveSelectionActionPosition,
  useFileCite,
  type FileCiteOffer,
} from "./fileCiteControls";
import { resolveFileCiteLineRange } from "./fileMarkdownCite.logic";
import {
  htmlCiteExcerpt,
  matchHtmlCiteQuote,
  projectHtmlText,
  type HtmlCiteMatch,
  type HtmlTextProjection,
} from "./htmlCiteSource";

export interface FrameCiteSelection {
  readonly frame: HTMLIFrameElement;
  readonly report: FrameSelectionReport;
  /** Null when the selected text is not in the page's source, which a strict cite refuses. */
  readonly match: HtmlCiteMatch | null;
  /** The page's HTML source as served to the frame. */
  readonly source: string;
}

type LoadedSource = { readonly html: string; readonly projection: HtmlTextProjection };

/**
 * Follows the text selection a sandboxed page under `host` reports (see FRAME_SELECTION_SCRIPT).
 * The page cannot be trusted to report what the reader selected, so a report counts only while
 * its frame has focus, new text needs the reader's recent input, and the quote is matched against
 * the page's source, fetched from the URL the frame loaded.
 */
function useFrameCiteSelection(options: {
  readonly host: HTMLElement | null;
  readonly tapCiteOn: boolean;
  readonly onSelection: (selection: FrameCiteSelection) => void;
  readonly onTap: (tapped: {
    readonly text: string;
    readonly match: HtmlCiteMatch | null;
    readonly source: string;
  }) => void;
  readonly onClear: () => void;
}) {
  const onSelection = useEffectEvent(options.onSelection);
  const onTap = useEffectEvent(options.onTap);
  const onClear = useEffectEvent(options.onClear);
  const { host, tapCiteOn } = options;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for selection reports from the frames under host
  useEffect(() => {
    if (host === null) return;
    const view = host.ownerDocument.defaultView ?? window;
    const sources = new Map<string, Promise<LoadedSource | null>>();
    const load = (src: string) => {
      let loaded = sources.get(src);
      if (loaded === undefined) {
        loaded = fetch(src)
          .then((response) => (response.ok ? response.text() : null))
          .then((html) => (html === null ? null : { html, projection: projectHtmlText(html) }))
          .catch(() => null);
        sources.set(src, loaded);
      }
      return loaded;
    };
    let reportedText: string | null = null;
    let latest = 0;
    let latestTap = 0;
    const onMessage = (event: MessageEvent) => {
      const tapped = tapCiteOn ? readFrameTapCite(event.data) : undefined;
      const report = readFrameSelection(event.data);
      if (report === undefined && tapped === undefined) return;
      const frame = Array.from(host.querySelectorAll("iframe")).find(
        (candidate) => candidate.contentWindow === event.source && !candidate.inert,
      );
      if (frame === undefined) return;
      if (tapped !== undefined) {
        if (
          frame.ownerDocument.activeElement !== frame ||
          view.navigator.userActivation?.isActive === false
        ) {
          return;
        }
        latestTap += 1;
        const ticket = latestTap;
        void load(frame.src).then((loaded) => {
          if (ticket !== latestTap || loaded === null || !frame.isConnected) return;
          const match = matchHtmlCiteQuote(loaded.projection, tapped);
          onTap({ text: tapped.text, match, source: loaded.html });
        });
        return;
      }
      if (report === undefined) return;
      latest += 1;
      if (report === null) {
        reportedText = null;
        onClear();
        return;
      }
      if (frame.ownerDocument.activeElement !== frame) return;
      // Scrolling moves a selection the reader made; only a new one needs their input.
      if (report.text !== reportedText && view.navigator.userActivation?.isActive === false) {
        return;
      }
      reportedText = report.text;
      const ticket = latest;
      void load(frame.src).then((loaded) => {
        if (ticket !== latest || loaded === null || !frame.isConnected) return;
        onSelection({
          frame,
          report,
          match: matchHtmlCiteQuote(loaded.projection, report),
          source: loaded.html,
        });
      });
    };
    view.addEventListener("message", onMessage);
    // Load events do not bubble. Each revision of the page loads in a frame of its own.
    const onLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) setFrameTapCiteMode(event.target, tapCiteOn);
    };
    host.addEventListener("load", onLoad, true);
    for (const frame of host.querySelectorAll("iframe")) setFrameTapCiteMode(frame, tapCiteOn);
    return () => {
      view.removeEventListener("message", onMessage);
      host.removeEventListener("load", onLoad, true);
    };
  }, [host, tapCiteOn]);
}

/** What a cite of `text` in the page takes from the page's source. */
function frameCiteQuote(
  text: string,
  match: HtmlCiteMatch | null,
  source: string,
): Omit<FileCiteOffer, "position"> {
  const lines =
    match === null ? null : resolveFileCiteLineRange(source, match.sourceStart, match.sourceEnd);
  return {
    startLine: lines?.startLine ?? 1,
    endLine: lines?.endLine ?? 1,
    quote: match?.quote ?? { text, prefix: "", suffix: "" },
    sourceText:
      match === null || lines === null
        ? ""
        : htmlCiteExcerpt(source, match.sourceStart, match.sourceEnd, lines.startLine),
    ...(lines === null ? { notInSource: true as const } : {}),
  };
}

/** Where a frame's viewport starts in the app's viewport. */
function frameOrigin(frame: HTMLIFrameElement) {
  const rect = frame.getBoundingClientRect();
  return { rect, x: rect.left + frame.clientLeft, y: rect.top + frame.clientTop };
}

/**
 * Offers Cite over text selected in an HTML page: a file's browser preview or a published render.
 * Citing lands a file comment chip in the composer draft, with the source lines and the quoted text.
 */
export function FileFrameCite(props: {
  /** Holds the preview's frames. */
  readonly host: HTMLElement | null;
  /** Where the touch chip and its comment form dock: the composer dock, or the file surface. */
  readonly anchor: HTMLElement | null;
  readonly raiseTouchChip?: boolean | undefined;
  /** "Cite items" is on: a tap in the page cites the tapped item. */
  readonly tapCiteOn?: boolean | undefined;
  readonly filePath: string;
  readonly sectionTitle?: string | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
}) {
  const cite = useFileCite(props);
  const citedFrame = useRef<HTMLIFrameElement | null>(null);
  useFrameCiteSelection({
    host: props.host,
    tapCiteOn: props.tapCiteOn === true,
    onSelection: ({ frame, report, match, source }) => {
      // A new selection settles any open form first, then offers Cite for itself.
      cite.settleComment();
      const origin = frameOrigin(frame);
      const bounds = {
        left: origin.x + report.bounds.left,
        top: origin.y + report.bounds.top,
        right: origin.x + report.bounds.right,
        bottom: origin.y + report.bounds.bottom,
      };
      if (!isSelectionRectVisible(bounds, [origin.rect])) {
        cite.setOffer(null);
        return;
      }
      citedFrame.current = frame;
      cite.setOffer({
        ...frameCiteQuote(report.text, match, source),
        position: report.touch
          ? null
          : resolveSelectionActionPosition({
              bounds: origin.rect,
              selectionRect: { right: origin.x + report.end.x, bottom: origin.y + report.end.y },
              viewport: { width: window.innerWidth, height: window.innerHeight },
            }),
      });
    },
    onTap: ({ text, match, source }) => {
      const tapped = { ...frameCiteQuote(text, match, source), position: null };
      if (!tapped.notInSource) {
        cite.citeTapped(tapped);
        return;
      }
      cite.settleComment();
      cite.setOffer(tapped);
    },
    onClear: () => cite.setOffer(null),
  });

  // Presses inside the frame never reach the app, so a press anywhere in the app outside the
  // Cite control dismisses the offer, as clicking away from a selection would.
  const offerShown = cite.offer !== null;
  const dismissOnOutsidePress = useEffectEvent((event: PointerEvent) => {
    const action = cite.getActionElement();
    if (event.target instanceof Node && action?.contains(event.target)) return;
    cite.setOffer(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds a document pointerdown listener while an offer shows, so a press elsewhere dismisses it
  useEffect(() => {
    if (!offerShown) return;
    const listener = (event: PointerEvent) => dismissOnOutsidePress(event);
    document.addEventListener("pointerdown", listener, true);
    return () => document.removeEventListener("pointerdown", listener, true);
  }, [offerShown]);

  return (
    <FileCiteControls
      cite={cite}
      anchor={props.anchor}
      raiseTouchChip={props.raiseTouchChip}
      filePath={props.filePath}
      composerDraftTarget={props.composerDraftTarget}
      environmentId={props.environmentId}
      projectId={props.projectId}
      onCited={() => {
        if (citedFrame.current !== null) clearFrameSelection(citedFrame.current);
      }}
      onDismiss={() => undefined}
    />
  );
}
