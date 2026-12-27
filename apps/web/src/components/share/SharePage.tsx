import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { sharedPrompt } from "~/sharing/shareDraft";
import { type ReceivedShare, receivedSharesAtom } from "~/sharing/shareInbox";

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SharePreview } from "./SharePreview";

export function SharePage({
  id,
  error,
}: {
  readonly id: string | undefined;
  readonly error: "unreadable" | "storage" | undefined;
}) {
  const gt = useGT();
  const result = useAtomValue(receivedSharesAtom);
  if (error !== undefined) {
    return (
      <ShareMessage
        title={gt`Could not receive the share`}
        description={
          error === "unreadable"
            ? gt`T3 could not read that share. Try sharing it again.`
            : gt`The phone did not have room to save that share.`
        }
      />
    );
  }
  if (AsyncResult.isInitial(result)) return <SharePageFrame>{null}</SharePageFrame>;
  const shares = AsyncResult.getOrElse(result, () => null);
  if (shares === null) {
    return (
      <ShareMessage
        title={gt`Could not open your shares`}
        description={gt`This browser did not let T3 Code read its storage.`}
      />
    );
  }
  if (id === undefined) return <ShareList shares={shares} />;
  const share = shares.find((candidate) => candidate.id === id);
  return share === undefined ? (
    <ShareMessage title={gt`That share is no longer here.`} />
  ) : (
    <SharePageFrame>
      <SharePreview key={share.id} share={share} />
    </SharePageFrame>
  );
}

function SharePageFrame({ children }: { readonly children: ReactNode }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
    </SidebarInset>
  );
}

function ShareMessage({
  title,
  description,
}: {
  readonly title: string;
  readonly description?: string;
}) {
  return (
    <SharePageFrame>
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{title}</EmptyTitle>
          {description ? <EmptyDescription>{description}</EmptyDescription> : null}
        </EmptyHeader>
      </Empty>
    </SharePageFrame>
  );
}

function ShareList({ shares }: { readonly shares: ReadonlyArray<ReceivedShare> }) {
  const gt = useGT();
  if (shares.length === 0) {
    return (
      <ShareMessage
        title={gt`No shares waiting`}
        description={gt`Choose T3 Code in Android's share sheet to start a thread with a link, text or files.`}
      />
    );
  }
  return (
    <SharePageFrame>
      <div className="mx-auto w-full max-w-xl p-4 sm:py-10">
        <h1 className="font-semibold text-xl">
          <T>Waiting shares</T>
        </h1>
        <ul className="mt-4 divide-y divide-border border-y border-border">
          {shares.map((share) => (
            <li key={share.id}>
              <Link
                to="/share"
                search={{ id: share.id }}
                dir="auto"
                className="flex min-h-12 items-center py-2 text-sm hover:text-foreground"
              >
                <span className="line-clamp-2 wrap-anywhere">
                  {sharedPrompt(share).text || share.files.map((file) => file.name).join(", ")}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </SharePageFrame>
  );
}
