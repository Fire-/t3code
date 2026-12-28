import { describe, expect, it } from "vite-plus/test";

import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectSupersededTurnFoldUpdateIds,
  selectTurnFoldSteerAnswerIds,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";
import { boundTurnFoldClassificationText } from "@t3tools/shared/turnFoldReplies";

describe("turnFoldReplies", () => {
  it("keeps the assistant context immediately before an answered question", () => {
    const entries: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "early", text: "Checking the codebase." },
      { kind: "work" },
      {
        kind: "assistant",
        id: "context",
        text: "The pin icon is just the hover button on the highlighted row.",
      },
      { kind: "reasoning" },
      { kind: "work", toolName: "AskUserQuestion" },
      { kind: "question-answer" },
      { kind: "work" },
      { kind: "assistant", id: "final", text: "Sol round 2 is running." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(entries)]).toEqual(["context"]);
  });

  it("folds a brief background update only once a newer reply replaces it", () => {
    const wake = { kind: "background-wake" } as const;
    const reply = (id: string, text = "Waiting on one more review."): TurnFoldReplyEntry => ({
      kind: "assistant",
      id,
      text,
    });
    const retained = (...entries: TurnFoldReplyEntry[]) => [
      ...selectRetainedTurnFoldAssistantIds(
        entries,
        undefined,
        selectSupersededTurnFoldUpdateIds(entries),
      ),
    ];
    const answer = reply("answer", "Do not deploy.");
    const update = reply("update");
    const final = reply("final", "Both reviews approved.");
    expect(retained(answer, wake, update, wake, final)).toEqual(["answer"]);
    // Findings and screenshots stay, even when a tool call ends their run.
    const report = reply("report", "x".repeat(400));
    const shot = reply("shot", "![After](/tmp/after.png)");
    expect(retained(answer, wake, report, { kind: "work" }, wake, shot, wake, final)).toEqual([
      "answer",
      "report",
      "shot",
    ]);
    // Nothing replaced it: the next wake never replied, or the user steered after reading it.
    expect(retained(answer, wake, update, wake)).toEqual(["answer", "update"]);
    const steer = { kind: "steer" } as const;
    const progress = reply("progress", "Checking the logs now.");
    expect(retained(answer, wake, update, wake, progress, { kind: "work" }, steer, final)).toEqual([
      "answer",
      "update",
    ]);
    // A steer turns the wake run into an answer to the user, even if another notice lands first.
    expect(retained(answer, wake, steer, wake, reply("steered"), wake, final)).toEqual([
      "answer",
      "steered",
    ]);
    // So does answering a question.
    const qa = { kind: "question-answer" } as const;
    expect(retained(answer, wake, update, qa, reply("decided"), wake, final)).toEqual([
      "answer",
      "update",
      "decided",
    ]);
    // A short progress note neither takes the answer's place nor outlives a steer.
    const note = { ...progress, phase: "commentary" } as const;
    expect(retained(answer, note, wake, final)).toEqual(["answer"]);
    const work = { kind: "work" } as const;
    expect(retained(progress, work, steer, work, wake, final)).toEqual([]);
    expect(retained(progress, work, qa, work, wake, final)).toEqual([]);
    // Long replies stay either way.
    const longNote: TurnFoldReplyEntry = {
      kind: "assistant",
      id: "long-note",
      text: "x".repeat(400),
      phase: "commentary",
    };
    expect(retained(answer, longNote, wake, final)).toEqual(["answer", "long-note"]);
    expect(retained(report, work, steer, work, wake, final)).toEqual(["report"]);
    // The prompt's run said nothing, so the first update is its answer.
    expect(retained({ kind: "work" }, wake, update, wake, final)).toEqual(["update"]);
  });

  describe("a long structured reply before more work", () => {
    const decisions = {
      kind: "assistant",
      id: "decisions",
      text: [
        "Decisions so far:",
        "",
        "1. The fold keeps the reply before an answered question visible so the question keeps its context after the collapse.",
        "2. A steer keeps the reply it responded to visible whenever the path back to it crossed an interactive pause of any kind.",
        "3. A thin short sign-off keeps the substantive answer it followed visible even after several housekeeping tools ran between them.",
        "4. Structured replies stay visible because a numbered list is the turn's real output, not interim progress narration.",
      ].join("\n"),
    } as const;
    const final = {
      kind: "assistant",
      id: "final",
      text: "All four decisions are now implemented and the full test suite passes locally, including the new fold retention cases; the web timeline and the mobile feed both pick the rule up through the shared selector, so no per-surface changes were needed, and I will open the pull request once the remaining checks settle.",
    } as const;
    const turnWithMoreWork = (...first: TurnFoldReplyEntry[]): TurnFoldReplyEntry[] => [
      ...first,
      { kind: "work" },
      { kind: "assistant", id: "progress", text: "Implementing the remaining decisions now." },
      { kind: "work" },
      final,
    ];

    it("keeps a long numbered-list reply visible after later work", () => {
      expect(decisions.text.length).toBeGreaterThanOrEqual(400);
      expect([...selectRetainedTurnFoldAssistantIds(turnWithMoreWork(decisions))]).toEqual([
        "decisions",
      ]);
    });

    it("keeps a long reply with a heading visible after later work", () => {
      const findings = {
        ...decisions,
        id: "findings",
        text: `## Findings\n\nThe fold selector now recognizes structured replies by their shape rather than by their position in the turn, so a section written early survives the collapse even when the agent keeps working afterward; the same rule serves both the web timeline and the mobile feed through one shared function, commentary progress notes stay hidden as before, and the reply a steer responded to keeps its existing behavior unchanged.`,
      };
      expect([...selectRetainedTurnFoldAssistantIds(turnWithMoreWork(findings))]).toEqual([
        "findings",
      ]);
    });

    it("does not keep a commentary reply", () => {
      expect([
        ...selectRetainedTurnFoldAssistantIds(
          turnWithMoreWork({ ...decisions, phase: "commentary" }),
        ),
      ]).toEqual([]);
    });

    it("does not keep long plain prose without structure", () => {
      const prose = {
        ...decisions,
        id: "prose",
        text: "I spent this pass reconciling the fold rules across the two surfaces, reading the shared selector and both of its callers, comparing the fixtures each test suite builds, walking the intermediate states a settled turn moves through before the collapse arrives, and convincing myself that the long decisions reply the agent wrote mid-turn was genuinely the turn's substance and worth keeping visible once the collapse happens.",
      };
      expect(prose.text.length).toBeGreaterThanOrEqual(400);
      expect([...selectRetainedTurnFoldAssistantIds(turnWithMoreWork(prose))]).toEqual([]);
    });

    it("does not keep a short list reply", () => {
      const shortList = {
        kind: "assistant" as const,
        id: "short-list",
        text: "Plan:\n\n- Add the rule\n- Retain structured replies",
      };
      expect([...selectRetainedTurnFoldAssistantIds(turnWithMoreWork(shortList))]).toEqual([]);
    });

    it("does not keep a long structured reply that is itself the terminal reply", () => {
      expect([
        ...selectRetainedTurnFoldAssistantIds([{ kind: "work" }, { kind: "work" }, decisions]),
      ]).toEqual([]);
    });
  });

  describe("a short sign-off after an answer", () => {
    const answer = {
      kind: "assistant",
      id: "answer",
      text: "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
    } as const;
    const watch = { kind: "work", toolName: "mcp__t3-code__watch_pull_request" } as const;
    const retained = (...entries: TurnFoldReplyEntry[]) => [
      ...selectRetainedTurnFoldAssistantIds([
        ...entries,
        { kind: "assistant", id: "final", text: "Watching #25632." },
      ]),
    ];

    it("keeps the answer when only housekeeping separates them", () => {
      expect(retained(answer, watch)).toEqual(["answer"]);
      expect(retained(answer, { kind: "reasoning" })).toEqual(["answer"]);
      expect(
        retained(answer, watch, { kind: "assistant", id: "note", text: "The watch is on." }),
      ).toEqual(["answer"]);
      expect(
        retained({ ...answer, text: `Let me know if you want changes. ${answer.text}` }, watch),
      ).toEqual(["answer"]);
      expect(
        retained({ ...answer, text: `Now I'm confident the fix is right. ${answer.text}` }, watch),
      ).toEqual(["answer"]);
      // A long structured reply is an answer even when it opens like a progress note.
      expect(
        retained(
          {
            ...answer,
            text: `I'm reviewing the diff. Findings:\n\n- **Finding 1:** ${answer.text}\n- **Finding 2:** ${answer.text}`,
          },
          watch,
        ),
      ).toEqual(["answer"]);
    });
    it("keeps a long answer when one tool call separates them", () => {
      const longAnswer = { ...answer, text: `## Findings\n\n- ${answer.text}\n- ${answer.text}` };
      const edit = { kind: "work" } as const;
      expect(retained(longAnswer, edit)).toEqual(["answer"]);
      // Server paging sees a long reply as this placeholder and must agree.
      expect(retained({ ...answer, text: "x".repeat(400) }, edit)).toEqual(["answer"]);
      expect(retained({ ...answer, text: "x".repeat(400) }, edit, edit)).toEqual([]);
      // A long structured reply stays visible however much work follows it.
      expect(retained(longAnswer, edit, edit)).toEqual(["answer"]);
      expect(retained(answer, edit)).toEqual([]);
    });
    it("excludes delivery=async messages from terminal selection and keeps them inline", () => {
      const asyncNote: TurnFoldReplyEntry = {
        kind: "assistant",
        id: "async-note",
        text: "Background job finished.",
        delivery: "async",
      };
      // Trailing async notification does not displace the non-async thin sign-off as terminal,
      // so the substantive answer before the sign-off is still retained alongside the async note.
      const withTrailingAsync: TurnFoldReplyEntry[] = [
        answer,
        watch,
        { kind: "assistant", id: "final", text: "Watching #25632." },
        asyncNote,
      ];
      expect(findTerminalTurnFoldAssistantIndex(withTrailingAsync)).toBe(2);
      expect([...selectRetainedTurnFoldAssistantIds(withTrailingAsync)]).toEqual([
        "async-note",
        "answer",
      ]);

      // When the only assistant message is async, there is no terminal reply boundary.
      const onlyAsync: TurnFoldReplyEntry[] = [{ kind: "work" }, asyncNote];
      expect(findTerminalTurnFoldAssistantIndex(onlyAsync)).toBe(-1);
      expect([...selectRetainedTurnFoldAssistantIds(onlyAsync)]).toEqual(["async-note"]);

      // Async notifications between steer and steer replies do not break steer-answer detection.
      const steeredWithAsync: TurnFoldReplyEntry[] = [
        { kind: "steer" },
        asyncNote,
        { kind: "assistant", id: "steer-ans", text: "Handled steer." },
        { kind: "assistant", id: "confirm", text: "All set." },
      ];
      expect([...selectTurnFoldSteerAnswerIds(steeredWithAsync)]).toEqual(["steer-ans"]);
      expect([
        ...selectTurnFoldSteerAnswerIds(steeredWithAsync, { includeConfirmingReply: true }),
      ]).toEqual(["steer-ans", "confirm"]);
    });
  });

  describe("bounded classification text", () => {
    const filler = "The review covered every contract, store query, and client merge path. ".repeat(
      8,
    );
    const lateList = `${filler}\n\n1. Keep the popover on the Tasks line.\n2. Fix the server fold text.`;
    const texts = [
      "Done.",
      "x".repeat(400),
      `  ${"x".repeat(398)}  `,
      " ".repeat(500),
      filler,
      `## Findings\n\n${filler}`,
      lateList,
      `${filler}\n\n- only one bullet`,
      `${filler}\n\n| a | b |`,
      `${filler}\n\`\`\`ts\nconst a = 1;\n\`\`\``,
    ];
    const signoff = { kind: "assistant", id: "final", text: "Done." } as const;
    const longFinal = { kind: "assistant", id: "final", text: filler } as const;
    const watch = { kind: "work", toolName: "mcp__t3-code__watch_pull_request" } as const;
    const work = { kind: "work" } as const;
    const shapes: ReadonlyArray<(reply: TurnFoldReplyEntry) => TurnFoldReplyEntry[]> = [
      (reply) => [reply, work, work, signoff],
      (reply) => [reply, work, signoff],
      (reply) => [reply, watch, signoff],
      (reply) => [reply, work, longFinal],
      (reply) => [{ kind: "steer" }, reply, signoff],
      (reply) => [work, reply],
    ];

    it("decides every turn the same as the full text", () => {
      for (const text of texts) {
        const bounded = boundTurnFoldClassificationText(text);
        expect(bounded.length).toBeLessThanOrEqual(400);
        for (const phase of [undefined, "commentary"] as const) {
          for (const shape of shapes) {
            const reply = (replyText: string): TurnFoldReplyEntry => ({
              kind: "assistant",
              id: "reply",
              text: replyText,
              ...(phase === undefined ? {} : { phase }),
            });
            const full = shape(reply(text));
            const cut = shape(reply(bounded));
            expect([...selectRetainedTurnFoldAssistantIds(cut)]).toEqual([
              ...selectRetainedTurnFoldAssistantIds(full),
            ]);
            expect([
              ...selectTurnFoldSteerAnswerIds(cut, { includeConfirmingReply: true }),
            ]).toEqual([...selectTurnFoldSteerAnswerIds(full, { includeConfirmingReply: true })]);
          }
        }
      }
    });

    it("keeps a list that starts past the bound", () => {
      const turn = [
        { kind: "assistant", id: "reply", text: boundTurnFoldClassificationText(lateList) },
        work,
        work,
        signoff,
      ] satisfies TurnFoldReplyEntry[];
      expect([...selectRetainedTurnFoldAssistantIds(turn)]).toEqual(["reply"]);
    });
  });
});
