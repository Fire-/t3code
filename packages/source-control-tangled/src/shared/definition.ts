import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  type ChangeRequestHostIdentity,
  type ChangeRequestProjectIdentity,
  defineSourceControl,
  isChangeRequestOnProjectHost,
  type IssueLink,
  parseChangeRequestPath,
  parseCommitPath,
  projectChangeRequestHost,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";

import { icon } from "./icon.ts";
import { tangledReferenceAutolinks } from "./referenceAutolinks.ts";

export const TANGLED_PUBLIC_HOST = "tangled.org";

/** The site, and the domain it moved from, which old links and remotes still name. */
const TANGLED_WEB_HOSTS = new Set([TANGLED_PUBLIC_HOST, "tangled.sh"]);
/** Tangled's own knots serve git below its domains, as `knot1.tangled.sh` does. */
const TANGLED_GIT_HOST = /^(?:[a-z0-9-]+\.)*tangled\.(?:org|sh)$/iu;

// An owner is a handle or a DID, whose colons a browser escapes. Either may carry a leading `@`.
const REPOSITORY = String.raw`(?:@|%40)?((?:did(?:%3a[a-z0-9._-]+)+|[^/@%]+)\/[^/]+)`;
const CHANGE_REQUEST_PATH = new RegExp(String.raw`^\/${REPOSITORY}\/pulls\/(\d+)(?:\/|$)`, "iu");
const ISSUE_PATH = new RegExp(
  String.raw`^\/${REPOSITORY}\/issues\/([A-Za-z0-9._:~-]+)(?:\/|$)`,
  "iu",
);
const COMMIT_PATH = new RegExp(String.raw`^\/${REPOSITORY}\/commit\/([0-9a-f]+)\/?$`, "iu");
const REPOSITORY_PAGE_PATH = new RegExp(
  String.raw`^\/(?!(?:organizations|settings|strings)\/)${REPOSITORY}\/(?:tree|blob|raw|pulls|issues|commits?|compare|history|pipelines|branches|tags|forks|stars|artifacts)(?:\/|$)`,
  "iu",
);
const ISSUE_ROUTES = new Set(["new", "edit"]);

const KIND = SourceControlProviderKind.make("tangled");

const isTangledWebHost = (hostname: string) => TANGLED_WEB_HOSTS.has(hostname.toLowerCase());

const withoutOwnerMark = (repository: string) => repository.replace(/^(?:@|%40)/iu, "");

/** `owner/name` as the CLI takes it, from a key that may escape a DID's colons. */
export function tangledRepository(path: string): string | null {
  try {
    const segments = withoutOwnerMark(path)
      .replace(/\.git$/iu, "")
      .split("/")
      .map(decodeURIComponent);
    return segments.length === 2 && segments.every((segment) => /^[^\s/]+$/u.test(segment))
      ? segments.join("/")
      : null;
  } catch {
    return null;
  }
}

/**
 * The DID a remote names a repository by, as `git@tangled.org:did:plc:abc` does. The appview finds
 * it from there, whichever knot serves it.
 */
export function repositoryDid(value: string): string | null {
  return (
    /^(?:(?:https?|ssh|git):\/\/[^/]+\/|[^/:\s]+:)?\/?(did:(?:plc|web):[a-z0-9._:%-]+?)(?:\.git)?\/?$/iu.exec(
      value.trim(),
    )?.[1] ?? null
  );
}

export const repositoryWebUrl = (repository: string) =>
  `https://${TANGLED_PUBLIC_HOST}/${withoutOwnerMark(repository)}`;

function parseChangeRequestUrl(url: URL) {
  const link = isTangledWebHost(url.hostname)
    ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH)
    : null;
  return link === null
    ? null
    : {
        ...link,
        host: TANGLED_PUBLIC_HOST,
        repositoryUrl: repositoryWebUrl(CHANGE_REQUEST_PATH.exec(url.pathname)![1]!),
      };
}

/** An issue from before Tangled numbered them is addressed by its record key, `3lzq4w5qk2c2a`. */
function parseIssueUrl(url: URL): IssueLink | null {
  if (!isTangledWebHost(url.hostname)) return null;
  const [, repository, key] = ISSUE_PATH.exec(url.pathname) ?? [];
  const scope = repository && tangledRepository(repository)?.toLowerCase();
  return scope && key && !ISSUE_ROUTES.has(key) && !/^0+$/u.test(key)
    ? { host: TANGLED_PUBLIC_HOST, scope, key }
    : null;
}

/** Every Tangled host, and an owner with or without its `@`, names the same repository. */
function canonicalRepositoryKey(key: string): string | null {
  const slash = key.indexOf("/");
  return slash > 0 && TANGLED_GIT_HOST.test(key.slice(0, slash))
    ? `${TANGLED_PUBLIC_HOST}/${withoutOwnerMark(key.slice(slash + 1))}`
    : null;
}

function repositoryKeyFromRemote(key: string): string | null {
  return canonicalRepositoryKey(key)?.replace(/\.git$/u, "") ?? null;
}

function sameRepository(left: string, right: string): boolean {
  const key = (value: string) => {
    const path = canonicalRepositoryPath(value);
    return canonicalRepositoryKey(path) ?? path;
  };
  return key(left) === key(right);
}

function changeRequestHost(identity: ChangeRequestHostIdentity): string {
  const host = projectChangeRequestHost(identity, KIND);
  return TANGLED_GIT_HOST.test(host) ? TANGLED_PUBLIC_HOST : host;
}

const isOnProjectHost = (
  identity: ChangeRequestProjectIdentity,
  link: Parameters<typeof isChangeRequestOnProjectHost>[2],
) => isChangeRequestOnProjectHost(changeRequestHost(identity), identity, link);

export const definition = defineSourceControl({
  kind: KIND,
  label: "Tangled",
  pickerLabel: "Tangled",
  icon,
  searchKeywords: ["atproto", "knot", "spindle", "tangled.sh"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  repositorySelector: ({ displayName, owner, name }) =>
    tangledRepository(displayName || (owner && name ? `${owner}/${name}` : "")),
  publicHost: TANGLED_PUBLIC_HOST,
  publishDescription: TANGLED_PUBLIC_HOST,
  publishHost: () => TANGLED_PUBLIC_HOST,
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  // Pushing over HTTPS needs `tangled auth setup-git` first.
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ repository, number, webUrl }) =>
    !Number.isSafeInteger(number) || number < 1
      ? null
      : changeRequestUrlBelow(webUrl || repositoryWebUrl(repository), `pulls/${number}`),
  parseChangeRequestUrl,
  commitUrl: (input) =>
    buildCommitUrl(
      { ...input, webUrl: input.webUrl || repositoryWebUrl(input.repository) },
      "commit",
    ),
  parseIssueUrl,
  parseCommitUrl: (url) => {
    const link = isTangledWebHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null;
    return link === null ? null : { ...link, host: TANGLED_PUBLIC_HOST };
  },
  repositoryUrlFromPage: (url) =>
    isTangledWebHost(url.hostname) ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH) : null,
  changeRequestUrlFromReferenceAutolink: (url) => {
    const [, repository, key] =
      (isTangledWebHost(url.hostname) && ISSUE_PATH.exec(url.pathname)) || [];
    return repository && key && /^[1-9]\d*$/u.test(key)
      ? `${repositoryWebUrl(repository)}/pulls/${key}`
      : null;
  },
  changeRequestActions: new Set(["merge", "close", "reopen", "approve-workflows"] as const),
  checkoutCommand: () => null,
  changeRequestCloseCommand: /\btangled\s+(?:pulls?|prs?)\s+(?:merge|close)\b/u,
  changeRequestCreateCommand: /\btangled\s+(?:pulls?|prs?)\s+(?:create|new)\b/u,
  authorProfileUrl: ({ login }) => `https://${TANGLED_PUBLIC_HOST}/${encodeURIComponent(login)}`,
  referenceAutolinks: tangledReferenceAutolinks,
  githubEmoji: true,
  omitsReviewVerdicts: true,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (url) => parsePullRequestUrl(url) !== null,
  checkoutChangeRequestHost: () => null,
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  recognizeRemote: ({ hostname, remoteUrl }) =>
    TANGLED_GIT_HOST.test(hostname) || repositoryDid(remoteUrl) !== null
      ? { kind: KIND, name: "Tangled", baseUrl: `https://${TANGLED_PUBLIC_HOST}` }
      : null,
  changeRequestHost,
  isChangeRequestInRepository: (identity, link) =>
    isOnProjectHost(identity, link) &&
    sameRepository(identity.canonicalKey, `${link.host}/${link.repository}`),
  canReadChangeRequestOnHost: isOnProjectHost,
});

export function parsePullRequestUrl(value: string) {
  try {
    return parseChangeRequestUrl(new URL(value));
  } catch {
    return null;
  }
}
