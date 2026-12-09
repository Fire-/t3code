import { type AssistantCitation, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import "~/index.css";
import { act, render } from "../../../test/render";
import { chooseAudioDestination, chooseTranscriptCleanup } from "../../speech/voiceConsent";

const mocks = vi.hoisted(() => ({
  observeSource: vi.fn(),
  dispose: vi.fn(),
  transcribeCalls: 0,
  transcript: null as Promise<string> | null,
}));
const environment = vi.hoisted(() => ({
  environmentId: "environment",
  serverConfig: {
    environment: { capabilities: { voiceTranscription: true, cloudVoiceTranscription: false } },
  },
}));
const preparedConnection = vi.hoisted(() => ({
  environmentId: "environment",
  label: "environment",
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  usePreparedConnection: ((environmentId: string | null) =>
    environmentId === preparedConnection.environmentId
      ? Option.some(preparedConnection)
      : Option.none()) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === environment.environmentId ? environment : null) as never,
}));
vi.mock(import("../../speech/runEnvironmentSpeech"), () => ({
  runEnvironmentSpeech: Effect.runPromise as never,
}));
vi.mock(import("@t3tools/client-runtime/voice-input"), async (importOriginal) => ({
  ...(await importOriginal()),
  getEnvironmentSpeechStatus: (() =>
    Effect.succeed({
      supported: true,
      state: "ready",
      modelId: "test-model",
      model: "Test",
      size: 1,
      supportsStreaming: false,
      supportsTranslation: false,
      acceleration: "auto",
      benchmarkTier: "accelerated",
      modelUnloadTimeout: "min_15",
      gpuDevices: [],
    })) as never,
}));
vi.mock(import("../../speech/browserVoiceInput"), () => ({
  createAppleSpeechVoiceInputPlatform: vi.fn() as never,
  createBrowserVoiceInputPlatform: (() => ({
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => ({
        locale: "en",
        transcribe: async () => {
          mocks.transcribeCalls += 1;
          return mocks.transcript ?? "dictated comment";
        },
      }),
    },
    cancelRecording() {},
    deleteRecording() {},
  })) as never,
}));
vi.mock(import("./AssistantCitationSource"), async (importOriginal) => ({
  ...(await importOriginal()),
  observeAssistantCitationCommentSource: mocks.observeSource,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
  Link: (({ children }: { children: ReactNode }) => <a>{children}</a>) as never,
}));

import { AssistantCitationChip } from "./AssistantCitationChip";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};

// The mocked source observer is shared, so every test starts by resetting it.
function setup() {
  mocks.observeSource.mockReset().mockReturnValue(mocks.dispose);
  mocks.dispose.mockClear();
  const source = document.createElement("p");
  source.textContent = "hello";
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);
  const sourceAnchor = { source, range, viewport: document.body } as AssistantCitationSourceAnchor;
  return { sourceAnchor, [Symbol.dispose]: () => source.remove() };
}

function mount(
  sourceAnchor: AssistantCitationSourceAnchor | undefined,
  onSave: () => boolean,
  chipCitation: AssistantCitation = citation,
  options?: {
    wrap?: (chip: ReactNode) => ReactNode;
    onRestoreFocus?: () => void;
  },
) {
  const wrap = options?.wrap ?? ((chip: ReactNode) => chip);
  function Composer() {
    const [open, setOpen] = useState(true);
    return wrap(
      <AssistantCitationChip
        citation={chipCitation}
        commentEditor={{
          open,
          sourceAnchor,
          onOpenChange: setOpen,
          onSave,
          ...(options?.onRestoreFocus ? { onRestoreFocus: options.onRestoreFocus } : {}),
        }}
      />,
    );
  }
  return render(
    <>
      <Composer />
      <button type="button">Outside</button>
    </>,
  );
}

const textarea = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on selected text"]');

async function typeComment(value: string) {
  const input = textarea()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function removeSource() {
  const { onUnavailable } = mocks.observeSource.mock.lastCall![0];
  await act(async () => onUnavailable());
}

async function clickButton(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => button!.click());
}

describe("citation comment source disappearance", () => {
  it("keeps a draft open and unsaved when the cited row unmounts mid-typing", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("if it's a good bug rep");
    await removeSource();

    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("if it's a good bug rep");

    await typeComment("if it's a good bug report");
    await clickButton("Save");
    expect(onSave).toHaveBeenCalledExactlyOnceWith("if it's a good bug report");
  });
});

describe("citation comment Enter shortcuts", () => {
  it("does not save on Alt+Enter or Ctrl+Alt+Enter", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("draft");

    const press = (init: KeyboardEventInit) =>
      act(async () => {
        textarea()!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
        );
      });
    await press({ altKey: true });
    await press({ altKey: true, ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();

    await press({});
    expect(onSave).toHaveBeenCalledExactlyOnceWith("draft");
  });
});

describe("citation comment discard confirmation", () => {
  const pressEscape = (target: Element) =>
    act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });

  it("asks before Escape or Cancel discards a typed comment", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("Check the second source");
    textarea()!.focus();
    textarea()!.setSelectionRange(2, 8);

    await pressEscape(textarea()!);
    expect(textarea()?.value).toBe("Check the second source");
    expect(document.activeElement?.textContent).toBe("Keep editing");

    await pressEscape(document.activeElement!);
    expect(document.activeElement).toBe(textarea());
    expect([textarea()!.selectionStart, textarea()!.selectionEnd]).toEqual([2, 8]);

    await clickButton("Cancel");
    await clickButton("Keep editing");
    expect(document.activeElement).toBe(textarea());

    await clickButton("Cancel");
    await clickButton("Discard");
    expect(textarea()).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });
});

it("keeps a draft open at the composer, preserving a rejected save for a later retry", async () => {
  using source = setup();
  const onSave = vi.fn(() => false);
  await using _screen = await mount(source.sourceAnchor, onSave);
  await typeComment("keep this draft");
  await removeSource();

  expect(onSave).not.toHaveBeenCalled();
  expect(textarea()?.value).toBe("keep this draft");
  await clickButton("Save");
  expect(onSave).toHaveBeenCalledWith("keep this draft");
  expect(textarea()?.value).toBe("keep this draft");
  onSave.mockReturnValue(true);
  await clickButton("Save");
  expect(onSave).toHaveBeenLastCalledWith("keep this draft");
  expect(textarea()).toBeNull();
});

describe("citation comment on touch", () => {
  function useTouch() {
    const realMatchMedia = window.matchMedia.bind(window);
    return vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  }
  const popup = () => document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
  const composerSurface = (chip: ReactNode) => (
    <div
      data-chat-composer-main-surface="true"
      style={{ position: "fixed", left: 16, right: 16, bottom: 8, height: 96 }}
    >
      {chip}
    </div>
  );

  it("opens without focusing the comment field, focuses on tap, and does not restore focus on close", async () => {
    // Upstream deleted the dictation tests whose consent setup left speech available for this file.
    chooseAudioDestination({ kind: "environment", environmentId: citation.environmentId });
    chooseTranscriptCleanup(false);
    using _touch = useTouch();
    using source = setup();
    const onRestoreFocus = vi.fn();
    await using _screen = await mount(
      source.sourceAnchor,
      vi.fn(() => true),
      citation,
      {
        wrap: composerSurface,
        onRestoreFocus,
      },
    );
    await vi.waitFor(() => expect(popup()?.getBoundingClientRect().width).toBeGreaterThan(0));
    await expect.element(page.getByRole("button", { name: "Start voice input" })).toBeVisible();

    expect(textarea()).not.toBeNull();
    expect(document.activeElement).not.toBe(textarea());

    await userEvent.click(textarea()!);
    expect(document.activeElement).toBe(textarea());

    await clickButton("Cancel");
    expect(textarea()).toBeNull();
    expect(onRestoreFocus).not.toHaveBeenCalled();
  });

  it("docks above the composer at its width instead of at the cited text", async () => {
    using _touch = useTouch();
    using source = setup();
    await using _screen = await mount(
      source.sourceAnchor,
      vi.fn(() => true),
      citation,
      {
        wrap: composerSurface,
      },
    );
    const surface = document.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    )!;
    await vi.waitFor(() => {
      const rect = popup()!.getBoundingClientRect();
      const composer = surface.getBoundingClientRect();
      expect(rect.width).toBeCloseTo(composer.width, 0);
      expect(rect.left).toBeCloseTo(composer.left, 0);
      expect(rect.bottom).toBeLessThanOrEqual(composer.top);
      expect(composer.top - rect.bottom).toBeLessThan(16);
    });
  });

  it("keeps desktop focus and cited-text anchoring on a fine pointer", async () => {
    using source = setup();
    const onRestoreFocus = vi.fn();
    await using _screen = await mount(
      source.sourceAnchor,
      vi.fn(() => true),
      citation,
      {
        wrap: composerSurface,
        onRestoreFocus,
      },
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea()));

    const surface = document.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    )!;
    const rect = popup()!.getBoundingClientRect();
    const composer = surface.getBoundingClientRect();
    expect(rect.bottom).toBeLessThan(composer.top - 32);

    await clickButton("Cancel");
    expect(onRestoreFocus).toHaveBeenCalledTimes(1);
  });
});

describe("citation comment quick replies", () => {
  it("saves a quick reply in one tap", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);

    await clickButton("Yes");

    expect(onSave).toHaveBeenCalledExactlyOnceWith("Yes");
    expect(textarea()).toBeNull();
  });

  it("puts a quick reply ahead of a typed comment", async () => {
    using source = setup();
    const onSave = vi.fn(() => true);
    await using _screen = await mount(source.sourceAnchor, onSave);
    await typeComment("but check the tests first");

    await clickButton("Rec");

    expect(onSave).toHaveBeenCalledExactlyOnceWith(
      "Go with your recommendation. but check the tests first",
    );
  });
});
