import { describe, expect, it } from "vite-plus/test";

import { familyStory } from "./families";

describe("familyStory", () => {
  it("tells the story of a year led by a driver it has no entry for", () => {
    const story = familyStory([
      { start: "2026-01-01", shares: { newDriver: 0.8, droid: 0.2 } },
      { start: "2026-02-01", shares: { "prime-agent": 1 } },
    ]);

    expect(story?.first.name).toBe("newDriver");
    expect(story?.switches.map(({ program }) => program.name)).toEqual(["Prime"]);
    expect(story?.leaders.map(({ name }) => name)).toEqual(["Prime", "newDriver"]);
  });

  it("skips periods led by prompts whose program nothing names", () => {
    const story = familyStory([
      { start: "2026-01-01", shares: { other: 1 } },
      { start: "2026-02-01", shares: { claudeAgent: 1 } },
    ]);

    expect(story?.first.name).toBe("Claude Code");
    expect(story?.switches).toEqual([]);
  });
});
