import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { mSource } from "gt-react";
import { beforeEach, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { checkSharedFiles, placeShareInDraft, sharedPrompt } from "./shareDraft";

const MB = 1024 * 1024;
const environmentId = EnvironmentId.make("environment-local");
const draftId = DraftId.make("draft-1");

function sizedFile(name: string, type: string, size: number): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

beforeEach(() => {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(environmentId, ProjectId.make("project-1")), draftId, {
      threadId: ThreadId.make("thread-1"),
    });
});

it("names every shared file it rejects and keeps the rest", () => {
  const files = [
    sizedFile("movie.mp4", "video/mp4", 51 * MB),
    sizedFile("empty.txt", "text/plain", 0),
    sizedFile("art.psd", "image/x-psd", MB),
    sizedFile("report.pdf", "application/pdf", 2 * MB),
  ];
  expect(checkSharedFiles(files, 100 * MB, mSource).map(({ rejection }) => rejection)).toEqual([
    "'movie.mp4' exceeds the 50 MB attachment limit.",
    "'empty.txt' is empty or could not be read.",
    expect.stringContaining("'art.psd'"),
    null,
  ]);
});

it("adds a share below a draft and reports it stored only once its file is uploaded", async () => {
  const report = new File(["report"], "report.pdf", { type: "application/pdf" });
  const share = {
    id: "share-1",
    createdAt: 0,
    title: "Report",
    text: "https://t3.codes/\u200breport",
    url: "",
    files: [report],
  };
  useComposerDraftStore.getState().setPrompt(draftId, "My own words");
  const { joinedDraft, rejections, stored } = await placeShareInDraft(
    draftId,
    sharedPrompt(share),
    checkSharedFiles(share.files, 50 * MB, mSource),
    mSource,
  );
  let isStored = false;
  void stored.then(() => {
    isStored = true;
  });
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(draftId);
  const [file] = draft?.files ?? [];
  expect(rejections).toEqual([]);
  expect(joinedDraft).toBe(true);
  expect(draft?.prompt).toBe("My own words\n\nReport\n\nhttps://t3.codes/report");
  expect(file?.name).toBe("report.pdf");
  await Promise.resolve();
  expect(isStored).toBe(false);

  store.removeFile(draftId, file!.id);
  await stored;
  expect(isStored).toBe(true);
});
