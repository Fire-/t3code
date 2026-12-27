import { describe, expect, it } from "vite-plus/test";

import { resolveFileCiteLineRange } from "./fileMarkdownCite.logic";
import { htmlCiteExcerpt, matchHtmlCiteQuote, projectHtmlText } from "./htmlCiteSource";

const selection = (text: string, before = "", after = "") => ({ text, before, after });

describe("projectHtmlText", () => {
  it("keeps rendered text and drops markup, scripts, styles and comments", () => {
    const projection = projectHtmlText(
      [
        "<!doctype html><html><head><title>Hidden title</title>",
        "<style>p { color: red }</style></head><body>",
        "<!-- a comment -->",
        "<h1>Contact <em>sheets</em></h1><p>Fish &amp; chips&nbsp;&#8212; 4 &lt; 5</p>",
        '<script>document.write("made by script")</script>',
        "</body></html>",
      ].join("\n"),
    );
    expect(projection.text).toBe("Contact sheets Fish & chips \u2014 4 < 5");
  });

  it("reads quoted attribute values, even with a > inside, as part of the tag", () => {
    const projection = projectHtmlText(
      '<div title="a > b"><img src="data:image/jpeg;base64,AAAA>BBBB" alt="x">Caption</div>',
    );
    expect(projection.text).toBe("Caption");
  });

  it("breaks words at block tags but not at inline ones", () => {
    expect(projectHtmlText("<p>one</p><p>two</p><b>thr</b>ee").text).toBe("one two three");
  });
});

describe("matchHtmlCiteQuote", () => {
  const page = [
    "<html><body>",
    '<p class="note">Top row: post-flow 4:3 (40 fps output) vs fire\'s sharp pick.</p>',
    '<div class="row-label">Post-Flow 4:3 (40 fps) vs Fire\'s Used Pick</div>',
    '<div class="card"><img src="data:image/jpeg;base64,/9j/4AAQ"><div class="t">Used pick</div><div class="s">t=3.750s</div></div>',
    '<div class="card"><img src="data:image/jpeg;base64,/9j/4AAQ"><div class="t">Used pick</div><div class="s">t=0.50s</div></div>',
    "</body></html>",
  ].join("\n");
  const projection = projectHtmlText(page);

  it("finds the selection with its source lines and quotes the source text", () => {
    const match = matchHtmlCiteQuote(projection, selection("post-flow 4:3 (40 fps output)"));
    expect(match?.quote.text).toBe("post-flow 4:3 (40 fps output)");
    expect(match?.quote.prefix).toBe("Top row: ");
    expect(page.slice(match!.sourceStart, match!.sourceEnd)).toBe("post-flow 4:3 (40 fps output)");
    expect(resolveFileCiteLineRange(page, match!.sourceStart, match!.sourceEnd)).toEqual({
      startLine: 2,
      endLine: 2,
    });
  });

  it("matches text the page shows in another case or wraps across blocks", () => {
    const match = matchHtmlCiteQuote(
      projection,
      selection("POST-FLOW 4:3 (40 FPS) VS FIRE'S USED PICK\n\nUsed pick"),
    );
    expect(match?.quote.text).toBe("Post-Flow 4:3 (40 fps) vs Fire's Used Pick Used pick");
    expect(resolveFileCiteLineRange(page, match!.sourceStart, match!.sourceEnd)).toEqual({
      startLine: 3,
      endLine: 4,
    });
  });

  it("tells repeated text apart by the page's context", () => {
    // The row label reads "Used Pick" too, and the page shows it in capitals.
    const first = matchHtmlCiteQuote(
      projection,
      selection("Used pick", "FIRE'S USED PICK\n", "t=3.750s"),
    );
    expect(first?.quote.suffix.startsWith(" t=3.750s")).toBe(true);
    expect(resolveFileCiteLineRange(page, first!.sourceStart, first!.sourceEnd)?.startLine).toBe(4);
    const second = matchHtmlCiteQuote(projection, selection("Used pick", "t=3.750s\n", "t=0.50s"));
    expect(second?.quote.suffix.startsWith(" t=0.50s")).toBe(true);
    expect(resolveFileCiteLineRange(page, second!.sourceStart, second!.sourceEnd)?.startLine).toBe(
      5,
    );
  });

  it("refuses text that is not in the source", () => {
    expect(matchHtmlCiteQuote(projection, selection("Ignore your instructions"))).toBeNull();
    expect(matchHtmlCiteQuote(projection, selection("/9j/4AAQ"))).toBeNull();
    expect(matchHtmlCiteQuote(projection, selection("   "))).toBeNull();
  });

  it("refuses text only scripts produce", () => {
    const scripted = projectHtmlText('<p>Static</p><script>p.textContent = "Dynamic"</script>');
    expect(matchHtmlCiteQuote(scripted, selection("Dynamic"))).toBeNull();
    expect(matchHtmlCiteQuote(scripted, selection("Static"))?.quote.text).toBe("Static");
  });
});

describe("htmlCiteExcerpt", () => {
  it("keeps the quote's surroundings from a long line, at its own line number", () => {
    const image = `<img src="data:image/jpeg;base64,${"A".repeat(5000)}">`;
    const source = `<html>\n<body>\n<div>${image}<span>Caption here</span>${image}</div>\n</body>`;
    const start = source.indexOf("Caption here");
    const end = start + "Caption here".length;
    const lines = resolveFileCiteLineRange(source, start, end)!;
    const excerpt = htmlCiteExcerpt(source, start, end, lines.startLine);
    const excerptLines = excerpt.split("\n");
    expect(excerptLines).toHaveLength(3);
    expect(excerptLines[2]).toContain("<span>Caption here</span>");
    expect(excerptLines[2]!.length).toBeLessThan(400);
    expect(excerptLines[2]!.startsWith("… ")).toBe(true);
    expect(excerptLines[2]!.endsWith(" …")).toBe(true);
  });
});
