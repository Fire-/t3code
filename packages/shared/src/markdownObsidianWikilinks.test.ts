import type { Root, RootContent } from "mdast";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import type { Root as HastRoot, RootContent as HastContent } from "hast";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
} from "./markdownPipeline.ts";

const pipelines = [CHAT_MARKDOWN_REMARK_PLUGINS, CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS].map(
  (plugins) => unified().use(remarkParse).use(plugins),
);

function shape(node: Root | RootContent): string {
  const wikilink = "data" in node && node.data?.hProperties?.dataWikilink !== undefined;
  if (node.type === "image") {
    const { width, height } = node.data?.hProperties ?? {};
    return `${wikilink ? "wiki" : ""}!(${node.alt})(${node.url})${width ?? ""}${height ? `x${height}` : ""}`;
  }
  if (node.type === "inlineCode" || node.type === "code") return `\`${node.value}\``;
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if (!("children" in node)) return "";
  const text = node.children.map(shape).join("");
  return node.type === "link" ? `${wikilink ? "wiki" : ""}(${text})(${node.url})` : text;
}

function render(markdown: string): string {
  const [first, second] = pipelines.map((processor) =>
    shape(processor.runSync(processor.parse(markdown), markdown) as Root),
  );
  expect(second).toBe(first);
  return first!;
}

describe("remarkObsidianWikilinks", () => {
  it.each([
    [
      "- [[Local Models Index]]: models",
      "wiki(Local Models Index)(Local%20Models%20Index.md): models",
    ],
    ["[[Tooling Index|tools]]", "wiki(tools)(Tooling%20Index.md)"],
    [
      "[[Hex Dictation Chunks#Next Steps]]",
      "wiki(Hex Dictation Chunks > Next Steps)(Hex%20Dictation%20Chunks.md#next-steps)",
    ],
    ["[[Tooling Index#^a1b2]]", "wiki(Tooling Index > ^a1b2)(Tooling%20Index.md#^a1b2)"],
    ["[[#Next Steps]]", "wiki(Next Steps)(#next-steps)"],
    [
      "[[DeepSeek V4.1 Flash Local Prep]]",
      "wiki(DeepSeek V4.1 Flash Local Prep)(DeepSeek%20V4.1%20Flash%20Local%20Prep.md)",
    ],
    ["[[Release v1.2]]", "wiki(Release v1.2)(Release%20v1.2.md)"],
    ["[[data/runs.csv]]", "wiki(data/runs.csv)(data/runs.csv)"],
    ["[[100% done?]]", "wiki(100% done?)(100%25%20done%3F.md)"],
    ["![[file.png]]", "wiki!(file.png)(file.png)"],
    ["![[file.png|300]]", "wiki!(file.png)(file.png)300"],
    ["![[file.png|300x200]]", "wiki!(file.png)(file.png)300x200"],
    ["![[Tooling Index]]", "wiki(Tooling Index)(Tooling%20Index.md)"],
    ["| a |\n| - |\n| [[Tooling Index\\|tools]] |", "awiki(tools)(Tooling%20Index.md)"],
  ])("links %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    ["`[[Tooling Index]]`", "`[[Tooling Index]]`"],
    ["```\n[[Tooling Index]]\n```", "`[[Tooling Index]]`"],
    ["[see [[Tooling Index]] here](https://t3.gg)", "(see [[Tooling Index]] here)(https://t3.gg)"],
    ["\\[[Tooling Index]]", "[[Tooling Index]]"],
    ["[\\[Tooling Index]]", "[[Tooling Index]]"],
    ["&#91;[Tooling Index]]", "[[Tooling Index]]"],
    ["[[ -f package.json ]]", "[[ -f package.json ]]"],
    ["[[1, 2], [3, 4]] and [[1, 2]]", "[[1, 2], [3, 4]] and [[1, 2]]"],
    ["[[javascript:alert(1)]]", "[[javascript:alert(1)]]"],
    ["[[//host/share]]", "[[//host/share]]"],
    ["[[Tooling", "[[Tooling"],
  ])("leaves %s as written", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it("links a written wikilink beside an escaped one", () => {
    expect(render("> \\[[a]] then\n> [[b]]")).toMatch(/^\[\[a\]\] then\s+wiki\(b\)\(b\.md\)$/);
  });

  it("keeps its marker and size through the sanitizer", () => {
    const processor = unified()
      .use(remarkParse)
      .use(CHAT_MARKDOWN_REMARK_PLUGINS)
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
    const found: Array<Record<string, unknown>> = [];
    const visit = (node: HastRoot | HastContent) => {
      if (node.type === "element" && (node.tagName === "a" || node.tagName === "img"))
        found.push(node.properties);
      if ("children" in node) node.children.forEach(visit);
    };
    visit(processor.runSync(processor.parse("[[a|b]] <b>x</b> ![[c.png|300]]")));
    expect(found).toMatchObject([
      { href: "a.md", dataWikilink: "[[a|b]]" },
      { src: "c.png", alt: "c.png", width: 300, dataWikilink: "![[c.png|300]]" },
    ]);
  });
});
