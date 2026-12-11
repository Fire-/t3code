import type { OrchestrationV2ApprovalEscalation } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { MessageSquareShareIcon } from "lucide-react";

/** The delegating thread's advice on a child's approval; only the user decides. */
export function ApprovalEscalationNote({
  escalation,
}: {
  escalation: OrchestrationV2ApprovalEscalation;
}) {
  const gt = useGT();
  return (
    <div
      role="note"
      aria-label={gt`Delegating thread's recommendation`}
      className="flex min-w-0 items-start gap-1.5 rounded-md border border-info/30 bg-info/8 px-2 py-1.5 text-xs"
    >
      <MessageSquareShareIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-info" />
      <p className="min-w-0 select-text wrap-anywhere">
        <span className="font-medium">
          {escalation.recommendation === "approve" ? (
            <T>Delegating thread: Recommends approving.</T>
          ) : (
            <T>Delegating thread: Recommends denying.</T>
          )}
        </span>{" "}
        <span className="text-muted-foreground">{escalation.why}</span>
      </p>
    </div>
  );
}
