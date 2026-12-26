import { expect, it } from "vite-plus/test";

import { shareSendAction } from "./shareSend";

it("sends a share once from its own thread, and never after an edit", () => {
  const send = { targetKey: "thread-1", prompt: "Read this" };
  const here = { targetKey: "thread-1", prompt: "Read this", state: "ready" } as const;
  expect(shareSendAction(send, here)).toBe("submit");
  expect(shareSendAction(null, here)).toBe("keep");
  expect(shareSendAction(send, { ...here, targetKey: "thread-2" })).toBe("keep");
  expect(shareSendAction(send, { ...here, state: "wait" })).toBe("keep");
  expect(shareSendAction(send, { ...here, state: "refuse" })).toBe("withdraw");
  expect(shareSendAction(send, { ...here, prompt: "Read this too" })).toBe("withdraw");
  expect(shareSendAction(send, { ...here, state: "wait", prompt: "" })).toBe("withdraw");
});
