import { createFileRoute } from "@tanstack/react-router";

import { SharePage } from "../components/share/SharePage";

function ShareRoute() {
  const { id, error } = Route.useSearch();
  return <SharePage key={id} id={id} error={error} />;
}

export const Route = createFileRoute("/_chat/share")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { id?: string | undefined; error?: "unreadable" | "storage" | undefined } => ({
    id: typeof raw.id === "string" ? raw.id : undefined,
    error: raw.error === "unreadable" || raw.error === "storage" ? raw.error : undefined,
  }),
  component: ShareRoute,
});
