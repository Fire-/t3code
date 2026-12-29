import type { ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "../index.css";

import { render } from "../../test/render";
import { ThreadSymbolForm } from "./ThreadSymbolForm";
import { Dialog, DialogPopup } from "./ui/dialog";

function renderForm(current: ThreadSymbol | null) {
  const onSubmit = vi.fn();
  const screen = render(
    <Dialog open>
      <DialogPopup>
        <ThreadSymbolForm
          title="Ship the importer"
          current={current}
          projectIcon={null}
          busy={false}
          onSubmit={onSubmit}
          onCancel={() => {}}
        />
      </DialogPopup>
    </Dialog>,
  );
  return { screen, onSubmit };
}

const drawn = (kind: "badge" | "icon") =>
  [...document.querySelectorAll<HTMLImageElement>(`img[data-preview="${kind}"]`)].map(
    (image) => image.getAttribute("src") ?? "",
  );

/** Waits for the preview to redraw as something other than `previous`. */
async function redrawn(kind: "badge" | "icon", previous: ReadonlyArray<string> = []) {
  await expect
    .poll(() => {
      const now = drawn(kind);
      return (
        now.length === 3 &&
        now.every((src, index) => src.startsWith("data:image/png") && src !== previous[index])
      );
    })
    .toBe(true);
  return drawn(kind);
}

describe("notification icon picker", () => {
  it("previews the draft live and saves an icon or letters with a color", async () => {
    const { screen: rendering, onSubmit } = renderForm(null);
    await using screen = await rendering;
    const start = await redrawn("badge");

    await screen.getByRole("searchbox").fill("flame");
    await screen.getByRole("button", { name: "Flame", exact: true }).click();
    await screen.getByRole("button", { name: "Orange" }).click();
    const flame = await redrawn("badge", start);
    await screen.getByRole("button", { name: "Save" }).click();
    expect(onSubmit).toHaveBeenLastCalledWith({
      symbol: { kind: "lucide", name: "flame", color: "orange" },
      pictureData: null,
    });

    await screen.getByRole("button", { name: "Monogram" }).click();
    await screen.getByRole("textbox", { name: "Letters" }).fill("ab");
    await redrawn("badge", flame);
    await screen.getByRole("button", { name: "Save" }).click();
    expect(onSubmit).toHaveBeenLastCalledWith({
      symbol: { kind: "monogram", text: "AB", color: "orange" },
      pictureData: null,
    });

    await screen.getByRole("textbox", { name: "Letters" }).fill("abc");
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    // Nothing to clear until a symbol is saved.
    expect(screen.getByRole("button", { name: "Clear" }).query()).toBeNull();
  });

  it("adds a picture to the large icon and clears a saved symbol", async () => {
    const { screen: rendering, onSubmit } = renderForm({
      kind: "monogram",
      text: "AB",
      color: "red",
    });
    await using screen = await rendering;
    const icons = await redrawn("icon");
    const badges = await redrawn("badge");

    const canvas = new OffscreenCanvas(40, 20);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#0000ff";
    context.fillRect(0, 0, 40, 20);
    const blob = await canvas.convertToBlob();
    await userEvent.upload(
      screen.getByLabelText("Picture file"),
      new File([blob], "face.png", { type: "image/png" }),
    );
    await redrawn("icon", icons);
    // The status bar keeps the letters.
    expect(drawn("badge")).toEqual(badges);
    await screen.getByRole("button", { name: "Save" }).click();
    expect(onSubmit).toHaveBeenLastCalledWith({
      symbol: { kind: "monogram", text: "AB", color: "red" },
      pictureData: expect.stringMatching(/^iVBOR/),
    });

    await screen.getByRole("button", { name: "Clear" }).click();
    expect(onSubmit).toHaveBeenLastCalledWith({ symbol: null, pictureData: null });
  });
});
