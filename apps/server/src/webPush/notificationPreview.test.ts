import { assert, describe, it } from "@effect/vitest";

import { cutPreview, notificationPreview, PREVIEW_CHARS } from "./notificationPreview.ts";

const length = (text: string) => Array.from(text).length;

describe("notification preview", () => {
  it("reads Markdown as plain text on one line", () => {
    const markdown = [
      "## Done",
      "",
      "I fixed **the login form** in `src/login_form.ts` ([diff](https://example.com/a_(b))).",
      "",
      "> Note: _all_ tests pass.",
      "- [x] added a test",
      "2) ran `rm *_tmp*`",
      "",
      "| file | lines |",
      "| --- | ---: |",
      "| a.ts | 3 |",
      "",
      "---",
      "```sh",
      "echo **not bold**",
      "```",
      "![chart](chart.png) max_retry_count stays.",
    ].join("\n");
    assert.strictEqual(
      notificationPreview("completed", markdown, PREVIEW_CHARS),
      "Done I fixed the login form in src/login_form.ts (diff). Note: all tests pass. added a test ran rm *_tmp* file lines a.ts 3 echo **not bold** chart max_retry_count stays.",
    );
  });

  it("keeps a command as it will run", () => {
    const command = "rm -rf __pycache__ && echo `date` > **/*.log\n# done";
    assert.strictEqual(
      notificationPreview("approval", command, PREVIEW_CHARS),
      "rm -rf __pycache__ && echo `date` > **/*.log # done",
    );
  });

  it("cuts at a sentence end, else a word end, within 400 characters", () => {
    const sentences = "This sentence has some words in it. ".repeat(30);
    const cut = cutPreview(sentences);
    assert.isAtMost(length(cut), PREVIEW_CHARS);
    assert.isTrue(cut.endsWith("in it.…"));

    const words = cutPreview("alpha beta ".repeat(100));
    assert.isAtMost(length(words), PREVIEW_CHARS);
    assert.match(words, /(alpha|beta)…$/);

    const short = "x".repeat(PREVIEW_CHARS);
    assert.strictEqual(cutPreview(short), short);
    assert.strictEqual(cutPreview(`${short}x`), `${"x".repeat(PREVIEW_CHARS - 1)}…`);
  });

  it("never splits an emoji or a CJK word", () => {
    const emoji = cutPreview("👩‍👩‍👧‍👦 ".repeat(200));
    assert.isAtMost(length(emoji), PREVIEW_CHARS);
    assert.isTrue(emoji.endsWith("👩‍👩‍👧‍👦…"));

    // No spaces to cut at: the end of a sentence still counts.
    const chinese = cutPreview("我已经修复了登录表单。".repeat(60));
    assert.isAtMost(length(chinese), PREVIEW_CHARS);
    assert.isTrue(chinese.endsWith("表单。…"));
    assert.isTrue(cutPreview("𠮷".repeat(500)).isWellFormed());
  });
});
