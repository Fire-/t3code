import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  FRAME_SELECTION_SCRIPT,
  readFrameSelection,
} from "@t3tools/shared/htmlRender";
import { HTML_RENDER_SECTION_TITLE } from "@t3tools/shared/reviewCommentFormat";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { useComposerDraftStore } from "~/composerDraftStore";
import { act, render } from "../../../test/render";

import { BrowserDocumentFrame } from "./BrowserDocumentFrame";
import { FileFrameCite } from "./FileFrameCite";

const environmentId = EnvironmentId.make("frame-cite-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

// Served as a workspace preview is: the file, then the scroll and selection reporter.
const pageSource = [
  "<!doctype html>",
  "<html><body>",
  '<h1 style="text-transform: uppercase">Pass two</h1>',
  '<p>Caption: <b>Neon</b> thumbnail sheet<img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></p>',
  '<p id="written"></p>',
  "<script>",
  'document.getElementById("written").textContent = "Words from a script";',
  "addEventListener('message', (event) => {",
  "  if (typeof event.data?.select !== 'string') return;",
  "  getSelection().selectAllChildren(document.querySelector(event.data.select));",
  "});",
  "parent.postMessage('page-ready', '*');",
  "</script>",
  "</body></html>",
].join("\n");

function pageReady() {
  return new Promise<void>((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data !== "page-ready") return;
      window.removeEventListener("message", onMessage);
      resolve();
    };
    window.addEventListener("message", onMessage);
  });
}

/** The page as served with `reporter`: a workspace preview's by default. */
function pageUrl(reporter = FILE_PREVIEW_SCROLL_SCRIPT) {
  const url = URL.createObjectURL(new Blob([pageSource + reporter], { type: "text/html" }));
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

function Harness(props: {
  readonly src: string;
  readonly filePath?: string;
  readonly sectionTitle?: string;
  readonly tapCiteOn?: boolean;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setHost} className="relative flex h-80 w-150 flex-col">
      <BrowserDocumentFrame
        src={props.src}
        title="Report"
        pdf={false}
        documentKey="report"
        documentId="report"
      />
      <div data-file-cite-dock="true" ref={setDock} />
      <FileFrameCite
        host={host}
        anchor={dock}
        filePath={props.filePath ?? "report.html"}
        sectionTitle={props.sectionTitle}
        tapCiteOn={props.tapCiteOn}
        composerDraftTarget={threadRef}
        environmentId={environmentId}
      />
    </div>
  );
}

function draftReviewComments() {
  return useComposerDraftStore.getState().getComposerDraft(threadRef)?.reviewComments ?? [];
}

/** Collects what the page reports about its selection. */
function selectionReports() {
  const reports: Array<ReturnType<typeof readFrameSelection>> = [];
  const listener = new AbortController();
  window.addEventListener(
    "message",
    (event) => {
      const report = readFrameSelection(event.data);
      if (report !== undefined) reports.push(report);
    },
    { signal: listener.signal },
  );
  return { reports, [Symbol.dispose]: () => listener.abort() };
}

function reportFrame() {
  const frame = page.getByTitle("Report").element() as HTMLIFrameElement;
  if (frame.contentWindow === null) throw new Error("expected the page's window");
  return frame;
}

function clearsDraft() {
  return {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(threadRef),
  };
}

describe("FileFrameCite", () => {
  // First, so no earlier test's input still counts as recent.
  it("ignores a selection the page makes without the reader's input", async () => {
    expect(navigator.userActivation.isActive).toBe(false);
    using _draft = clearsDraft();
    using source = pageUrl();
    using selection = selectionReports();
    const ready = pageReady();
    await using screen = await render(
      <>
        <button type="button">Elsewhere</button>
        <Harness src={source.url} />
      </>,
    );
    await ready;
    using fetched = vi.spyOn(window, "fetch");
    const pageSelects = async (selector: string) => {
      const reported = selection.reports.length;
      reportFrame().contentWindow!.postMessage({ select: selector }, "*");
      await vi.waitFor(() => expect(selection.reports).toHaveLength(reported + 1));
      // The cite listener ran in the same dispatch, after this test's; a report it took would
      // have loaded the page's source to match the quote against.
      expect(fetched).not.toHaveBeenCalledWith(reportFrame().src);
    };

    // The frame has neither focus nor the reader's input.
    await pageSelects("b");
    // Focused by the app rather than the reader, so there is no input.
    await act(() => reportFrame().focus());
    expect(document.activeElement).toBe(reportFrame());
    await pageSelects("h1");
    // The reader's input went to the app, not to the unfocused page.
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
    expect(navigator.userActivation.isActive).toBe(true);
    expect(document.activeElement).not.toBe(reportFrame());
    await pageSelects("b");
    expect(page.getByRole("button", { name: /cite/i }).query()).toBeNull();
  });

  it("cites a word the reader selects, with its source line and quote", async () => {
    using _draft = clearsDraft();
    using source = pageUrl();
    using selection = selectionReports();
    await using _screen = await render(<Harness src={source.url} />);
    await page.frameLocator(page.getByTitle("Report")).getByText("Neon").dblClick();

    const cite = page.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await cite.click();
    expect(draftReviewComments()).toEqual([
      expect.objectContaining({
        filePath: "report.html",
        startIndex: 3,
        endIndex: 3,
        rangeLabel: "L4",
        text: "",
        quote: {
          exact: "Neon",
          prefix: "Pass two Caption: ",
          // Text a script writes is not in the source, so it is no context either.
          suffix: " thumbnail sheet",
        },
      }),
    ]);
    // The excerpt keeps the quote's neighbourhood, not the whole line with its inline image.
    expect(draftReviewComments()[0]?.diff).toContain("<b>Neon</b> thumbnail sheet");
    await expect.element(page.getByRole("textbox", { name: "Comment on lines L4" })).toBeVisible();
    // Citing clears the page's selection, as it does for the app's own text.
    await vi.waitFor(() => expect(selection.reports.at(-1)).toBeNull());
  });

  it("cites a published render under its own section, named after the page", async () => {
    using _draft = clearsDraft();
    // A render's page reports selections with the reporter the asset route appends on request.
    using source = pageUrl(FRAME_SELECTION_SCRIPT);
    await using _screen = await render(
      <Harness src={source.url} filePath="Report.html" sectionTitle={HTML_RENDER_SECTION_TITLE} />,
    );
    await page.frameLocator(page.getByTitle("Report")).getByText("Neon").dblClick();

    const cite = page.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await cite.click();
    expect(draftReviewComments()).toEqual([
      expect.objectContaining({
        filePath: "Report.html",
        sectionTitle: "HTML render",
        rangeLabel: "L4",
        quote: { exact: "Neon", prefix: "Pass two Caption: ", suffix: " thumbnail sheet" },
      }),
    ]);
    expect(draftReviewComments()[0]?.diff).toContain("<b>Neon</b> thumbnail sheet");
  });

  it("refuses text the page wrote that its source does not hold", async () => {
    using _draft = clearsDraft();
    using source = pageUrl();
    await using _screen = await render(<Harness src={source.url} />);
    await page.frameLocator(page.getByTitle("Report")).getByText("Words from a script").dblClick();

    const refused = page.getByRole("button", { name: "Only text in the page source can be cited" });
    await expect.element(refused).toBeVisible();
    await expect.element(refused).toBeDisabled();
    await expect.element(refused).toHaveTextContent("Not in the page source");
    expect(draftReviewComments()).toEqual([]);
  });

  it("docks the Cite chip for a touch selection", async () => {
    using _draft = clearsDraft();
    using source = pageUrl();
    const ready = pageReady();
    await using _screen = await render(<Harness src={source.url} />);
    await ready;
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const box = reportFrame().getBoundingClientRect();
    const point = { x: outer.left + box.left + 20, y: outer.top + box.top + 20 };
    await cdp().send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp().send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await vi.waitFor(() => expect(document.activeElement).toBe(reportFrame()));
    reportFrame().contentWindow!.postMessage({ select: "b" }, "*");

    const chip = page.getByRole("button", { name: "Cite selection", exact: true });
    await expect.element(chip).toBeVisible();
    expect(chip.element().closest("[data-file-cite-dock]")).not.toBeNull();
  });

  it("cites the tapped item with its source line while Cite items is on", async () => {
    using _draft = clearsDraft();
    using source = pageUrl();
    const ready = pageReady();
    await using _screen = await render(<Harness src={source.url} tapCiteOn />);
    await ready;
    const report = page.frameLocator(page.getByTitle("Report"));

    await report.getByText("Neon").click();
    await vi.waitFor(() =>
      expect(draftReviewComments()).toEqual([
        expect.objectContaining({
          filePath: "report.html",
          rangeLabel: "L4",
          quote: expect.objectContaining({ exact: "Caption: Neon thumbnail sheet" }),
        }),
      ]),
    );
    await expect.element(page.getByRole("textbox", { name: "Comment on lines L4" })).toBeVisible();

    await report.getByText("Pass two").click();
    await vi.waitFor(() =>
      expect(draftReviewComments()).toEqual([expect.objectContaining({ rangeLabel: "L3" })]),
    );

    await report.getByText("Words from a script").click();
    await expect
      .element(page.getByRole("button", { name: "Only text in the page source can be cited" }))
      .toBeDisabled();
  });
});
