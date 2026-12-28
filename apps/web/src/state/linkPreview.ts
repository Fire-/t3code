import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LinkPreview } from "@t3tools/contracts/linkPreview";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export function linkPreviewAtom(environmentId: EnvironmentId, url: string) {
  return serverEnvironment.linkPreview({ environmentId, input: { url } });
}

/** Resolves null when the page says nothing, which the server decides within five seconds. */
export function readLinkPreview(
  atom: ReturnType<typeof linkPreviewAtom>,
): Promise<LinkPreview | null> {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom).pipe(
      Effect.timeout("6 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}
