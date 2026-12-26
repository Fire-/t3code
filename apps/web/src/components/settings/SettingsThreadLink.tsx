import { threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadReference } from "@t3tools/contracts/orchestrationV2";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { textDirection } from "~/textDirection";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { useLinkedThreadOpen } from "../../state/linkedThreadView";
import { useThreadTitle } from "../../state/threadTitles";
import { buildThreadRouteParams } from "../../threadRoutes";

/** A thread a settings row came from, by its current title. */
export function SettingsThreadLink({
  environmentId,
  reference,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: OrchestrationV2ThreadReference;
}) {
  const gt = useGT();
  const ref = threadReferenceRef(reference, environmentId);
  const title = useThreadTitle(ref, environmentId) || reference.title?.trim() || gt`Open thread`;
  const open = useLinkedThreadOpen(environmentId, ref.environmentId);
  const linkProps = {
    className: "max-w-64 truncate underline underline-offset-2 hover:text-foreground",
    dir: textDirection(title),
  };
  return open === "direct" ? (
    <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} {...linkProps}>
      {title}
    </Link>
  ) : (
    <Link
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={linkedThreadRouteParams({ viaEnvironmentId: environmentId, ...ref })}
      {...linkProps}
    >
      {title}
    </Link>
  );
}
