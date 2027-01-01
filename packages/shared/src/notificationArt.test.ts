import type { ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import type { WebPushPayload } from "@t3tools/contracts/webPush";
import * as Lucide from "lucide";
import { describe, expect, it } from "vite-plus/test";

import { notificationArt, threadSymbolProblem } from "./notificationArt.ts";

const flame: ThreadSymbol = { kind: "lucide", name: "flame", color: "orange" };
const picture = "a".repeat(64);

describe("notificationArt", () => {
  it("takes the thread's symbol, then its project's icon, then nothing", () => {
    const projectIcon = { kind: "monogram", text: "PR", color: "blue" } as const;
    const art = (
      symbol: ThreadSymbol | null,
      icon: Parameters<typeof notificationArt>[0]["projectIcon"],
    ) => notificationArt({ status: "completed", symbol, projectIcon: icon });

    expect(art(flame, projectIcon)).toMatchObject({ color: "#f97316" });
    expect(art(flame, projectIcon).outline).toHaveLength(1);
    expect(art(null, projectIcon)).toEqual({
      status: "completed",
      color: "#3b82f6",
      letters: "PR",
    });
    expect(art(null, { kind: "emoji", emoji: "🌶️" })).toEqual({ status: "completed", emoji: "🌶️" });
    expect(art(null, null)).toEqual({ status: "completed" });
    // A name this build of Lucide does not have falls back like no symbol at all.
    expect(art({ ...flame, name: "no-such-icon" }, projectIcon)).toMatchObject({ letters: "PR" });
  });

  it("gives a picture's badge the symbol's letters, else T3", () => {
    const art = (symbol: ThreadSymbol) =>
      notificationArt({ status: "input", symbol, projectIcon: null });

    expect(art({ ...flame, picture })).toEqual({
      status: "input",
      color: "#f97316",
      picture: `/api/thread-symbol-pictures/${picture}`,
    });
    expect(art({ kind: "monogram", text: "AB", color: "red", picture }).letters).toBe("AB");
  });

  it("keeps the push under 4 KB with the longest symbol", () => {
    // Three bytes each in UTF-8, at the longest the server sends.
    const wide = (length: number) => "€".repeat(length);
    const sizes = Object.keys(Lucide.icons).map((pascal) => {
      const name = (pascal.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase();
      const payload: WebPushPayload = {
        title: wide(80),
        body: wide(200),
        tag: `/${"e".repeat(64)}/${"t".repeat(160)}`,
        path: `/${"e".repeat(64)}/${"t".repeat(160)}`,
        art: notificationArt({
          status: "approval",
          symbol: { kind: "lucide", name, color: "orange" },
          projectIcon: null,
        }),
      };
      return new TextEncoder().encode(JSON.stringify(payload)).length;
    });
    // aes128gcm adds an 86-byte header, a delimiter and a 16-byte tag.
    expect(Math.max(...sizes) + 103).toBeLessThan(4096);
  });

  it("refuses an unknown icon name and more than two letters", () => {
    expect(threadSymbolProblem(flame)).toBeNull();
    expect(threadSymbolProblem({ ...flame, name: "code-2" })).toBeNull();
    expect(threadSymbolProblem({ ...flame, name: "flamez" })).toContain("flamez");
    expect(threadSymbolProblem({ kind: "monogram", text: "ABC", color: "red" })).not.toBeNull();
  });
});
