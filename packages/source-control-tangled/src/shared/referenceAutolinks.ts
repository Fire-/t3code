import type { ReferenceAutolink } from "@t3tools/source-control-core/shared/definition";

// `#12`, and a commit SHA of 7 characters up to a SHA-256 repository's 64.
const REFERENCE = /(?<![\w./\\#@-])(?:#([1-9]\d*)|([a-f\d]{7,64}))(?![\w/\\@-]|\.{1,3}\w)/giu;
tangledReferenceAutolinks.candidate = /#\d|[a-f\d]{7}/iu;
/** Tangled's own renderer shortens a commit to 8 characters. */
const SHORT_SHA_LENGTH = 8;

export function tangledReferenceAutolinks(
  text: string,
  repositoryUrl: string,
): ReadonlyArray<ReferenceAutolink> {
  if (!tangledReferenceAutolinks.candidate.test(text)) return [];
  let url: URL;
  try {
    url = new URL(repositoryUrl);
  } catch {
    return [];
  }
  const [owner, repo] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || !/^https?:$/u.test(url.protocol)) return [];
  const base = `${url.origin}/${owner}/${repo}`;
  const links: ReferenceAutolink[] = [];
  for (const match of text.matchAll(REFERENCE)) {
    const [matched, number, sha] = match;
    if (number) {
      // Issues and pull requests share one sequence; the issue page redirects to a pull request.
      links.push({
        index: match.index,
        text: matched,
        label: matched,
        url: `${base}/issues/${number}`,
        kind: "reference",
      });
      // A run of digits is a number far more often than a SHA.
    } else if (sha && /[a-f]/iu.test(sha)) {
      links.push({
        index: match.index,
        text: matched,
        label: sha.slice(0, SHORT_SHA_LENGTH),
        url: `${base}/commit/${sha}`,
        kind: "commit",
      });
    }
  }
  return links;
}
