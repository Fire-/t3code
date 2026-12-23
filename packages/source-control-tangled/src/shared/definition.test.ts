import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl, repositoryDid, tangledRepository } from "./definition.ts";

const SHA1 = "cebaf84a4fe3776f27359ef1d978f0650d6b0e51";
const SHA256 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

describe("Tangled definition", () => {
  it.each([
    ["git@tangled.org:tangled.org/core", true],
    ["alice.tngl.sh@tangled.org:alice.tngl.sh/site", true],
    ["https://tangled.org/@owner/repo.git", true],
    ["git@tangled.sh:owner/repo", true],
    ["ssh://git@knot1.tangled.sh:2222/owner/repo", true],
    ["https://tangled.org.evil.test/owner/repo", false],
    ["git@nottangled.org:owner/repo", false],
    ["git@github.com:owner/repo.git", false],
  ])("recognizes the remote %s: %s", (remote, tangled) => {
    expect(recognizeRemoteWith(definition, remote)?.kind ?? null).toBe(tangled ? "tangled" : null);
  });

  it("reads a repository's own DID from a remote on any knot", () => {
    for (const remote of [
      "git@tangled.org:did:plc:abc123",
      "https://tangled.org/did:plc:abc123",
      "https://knot.example.com/did:plc:abc123.git",
      "ssh://git@knot.example.com:2222/did:plc:abc123",
    ]) {
      expect(repositoryDid(remote), remote).toBe("did:plc:abc123");
      expect(recognizeRemoteWith(definition, remote)?.kind, remote).toBe("tangled");
    }
    expect(repositoryDid("did:plc:abc123")).toBe("did:plc:abc123");
    for (const remote of ["git@tangled.org:did:plc:abc123/repo", "https://example.com/owner/repo"])
      expect(repositoryDid(remote), remote).toBeNull();
  });

  it("keys every spelling of a repository alike", () => {
    for (const key of [
      "tangled.org/owner/repo",
      "tangled.sh/@owner/repo",
      "tangled.org/%40owner/repo",
      "knot1.tangled.sh/owner/repo",
    ])
      expect(definition.canonicalRepositoryKey?.(key), key).toBe("tangled.org/owner/repo");
    expect(definition.repositoryKeyFromRemote?.("tangled.sh/%40owner/repo.git")).toBe(
      "tangled.org/owner/repo",
    );
    expect(definition.canonicalRepositoryKey?.("github.com/@owner/repo")).toBeNull();
  });

  it("names a DID owner's repository as the CLI takes it", () => {
    expect(tangledRepository("did%3aplc%3aabc123/repo.git")).toBe("did:plc:abc123/repo");
    expect(tangledRepository("%40owner/repo")).toBe("owner/repo");
    expect(tangledRepository("owner")).toBeNull();
    expect(tangledRepository("owner/a%2Fb")).toBeNull();
  });

  it("reads pull requests on its own hosts only", () => {
    const expected = {
      host: "tangled.org",
      repository: "owner/repo",
      number: 5053,
      repositoryUrl: "https://tangled.org/owner/repo",
    };
    for (const url of [
      "https://tangled.org/owner/repo/pulls/5053",
      "https://tangled.org/owner/repo/pulls/5053/latest",
      "https://tangled.org/@owner/repo/pulls/5053/round/2",
      "https://tangled.sh/%40owner/repo/pulls/5053?x=1#comment",
    ])
      expect(parsePullRequestUrl(url), url).toEqual(expected);
    expect(
      parsePullRequestUrl("https://tangled.org/did%3Aplc%3Aabc123/repo/pulls/7"),
    ).toMatchObject({ repository: "did%3aplc%3aabc123/repo", number: 7 });
    for (const url of [
      "https://tangled.org/owner/repo/pulls/new",
      "https://tangled.org/owner/repo/pulls/0",
      "https://codeberg.org/owner/repo/pulls/5",
      "https://tangled.org.evil.test/owner/repo/pulls/5",
    ])
      expect(parsePullRequestUrl(url), url).toBeNull();
  });

  it("reads issues by number or record key", () => {
    const issue = (path: string) =>
      definition.parseIssueUrl?.(new URL(`https://tangled.sh${path}`)) ?? null;
    expect(issue("/@Owner/repo/issues/5052")).toEqual({
      host: "tangled.org",
      scope: "owner/repo",
      key: "5052",
    });
    expect(issue("/did%3Aplc%3Aabc123/repo/issues/3lzq4w5qk2c2a")).toEqual({
      host: "tangled.org",
      scope: "did:plc:abc123/repo",
      key: "3lzq4w5qk2c2a",
    });
    expect(issue("/owner/repo/issues/new")).toBeNull();
    expect(issue("/owner/repo/issues")).toBeNull();
  });

  it("reads and writes SHA-1 and SHA-256 commit links", () => {
    for (const sha of [SHA1, SHA256]) {
      const url = `https://tangled.org/owner/repo/commit/${sha}`;
      expect(definition.parseCommitUrl?.(new URL(url))).toEqual({
        host: "tangled.org",
        repository: "owner/repo",
        sha,
      });
      expect(definition.commitUrl?.({ host: "tangled.sh", repository: "@owner/repo", sha })).toBe(
        url,
      );
    }
    expect(
      definition.parseCommitUrl?.(new URL("https://tangled.org/owner/repo/commit/abc1234")),
    ).toBeNull();
  });

  it("matches links to a project cloned from any Tangled host", () => {
    const identity = {
      canonicalKey: "knot1.tangled.sh/owner/repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "git@knot1.tangled.sh:owner/repo",
      },
    };
    expect(definition.changeRequestHost?.(identity)).toBe("tangled.org");
    const matches = (url: string) =>
      definition.isChangeRequestInRepository(identity, parsePullRequestUrl(url)!);
    expect(matches("https://tangled.org/@Owner/Repo/pulls/1")).toBe(true);
    expect(matches("https://tangled.org/owner/other/pulls/1")).toBe(false);
  });

  it("finds the repository a page is in", () => {
    const repository = (url: string) => definition.repositoryUrlFromPage?.(new URL(url));
    expect(repository("https://tangled.org/owner/repo/tree/main/src?x=1")).toBe(
      "https://tangled.org/owner/repo",
    );
    expect(repository("https://tangled.org/owner/repo")).toBeNull();
    expect(repository("https://tangled.org/settings/repo/tags")).toBeNull();
  });

  it("offers the pull request a numbered reference might name", () => {
    const candidate = (url: string) =>
      definition.changeRequestUrlFromReferenceAutolink(new URL(url));
    expect(candidate("https://tangled.org/owner/repo/issues/12")).toBe(
      "https://tangled.org/owner/repo/pulls/12",
    );
    expect(candidate("https://tangled.org/owner/repo/issues/3lzq4w5qk2c2a")).toBeNull();
    expect(candidate("https://github.com/owner/repo/issues/12")).toBeNull();
  });

  it("spots shell commands that open, merge or close a pull request", () => {
    expect(definition.changeRequestCreateCommand?.test("tangled pull create --title x")).toBe(true);
    expect(definition.changeRequestCreateCommand?.test("tangled issue create")).toBe(false);
    expect(definition.changeRequestCloseCommand?.test("tangled pr merge 4 --squash")).toBe(true);
    expect(definition.changeRequestCloseCommand?.test("tangled pull view 4")).toBe(false);
  });

  it("links numbered references and commits in plain text", () => {
    const links = (text: string) =>
      definition.referenceAutolinks!(text, "https://tangled.org/owner/repo").map(
        ({ text: source, label, url, kind }) => [source, label, url, kind],
      );
    const base = "https://tangled.org/owner/repo";
    expect(links(`Fixes #42 in abc1234, then ${SHA256}.`)).toEqual([
      ["#42", "#42", `${base}/issues/42`, "reference"],
      ["abc1234", "abc1234", `${base}/commit/abc1234`, "commit"],
      [SHA256, SHA256.slice(0, 8), `${base}/commit/${SHA256}`, "commit"],
    ]);
    expect(links("20260730 x#1 #0 path/abc1234 abc1234.ts")).toEqual([]);
  });
});
