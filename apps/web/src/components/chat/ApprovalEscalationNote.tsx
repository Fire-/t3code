import type { OrchestrationV2ApprovalEscalation } from "@t3tools/contracts/orchestrationV2";
import { T, useGT } from "gt-react";
import { MessageSquareShareIcon } from "lucide-react";

/** Advice from the thread that delegated or supervises this one; only the user decides. */
export function ApprovalEscalationNote({
  escalation,
}: {
  escalation: OrchestrationV2ApprovalEscalation;
}) {
  const gt = useGT();
  const name = escalation.byTitle?.trim();
  return (
    <div
      role="note"
      aria-label={name ? gt`${{ name }}'s recommendation` : gt`Another thread's recommendation`}
      className="flex min-w-0 items-start gap-1.5 rounded-md border border-info/30 bg-info/8 px-2 py-1.5 text-xs"
    >
      <MessageSquareShareIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-info" />
      <p className="min-w-0 select-text wrap-anywhere">
        <span className="font-medium">{name ? `${name}:` : <T>Another thread:</T>}</span>{" "}
        <span className="text-muted-foreground">{escalation.why}</span>{" "}
        <span className="font-medium">
          {escalation.recommendation === "approve" ? (
            <T>Recommends approving.</T>
          ) : (
            <T>Recommends denying.</T>
          )}
        </span>
      </p>
    </div>
  );
}
