import { createFileRoute, Navigate } from "@tanstack/react-router";

import { MemorySettingsPanel } from "../components/settings/MemorySettings";
import { useHasAgentMemoryEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/memory")({
  component: MemorySettingsRoute,
});

function MemorySettingsRoute() {
  const enabled = useHasAgentMemoryEnvironment();
  // Only redirect once every environment reported; one may support memory after another loads.
  const { isReady, environments } = useEnvironments();
  const allReported =
    isReady && environments.every((environment) => environment.serverConfig !== null);
  if (!enabled && allReported) return <Navigate to="/settings/general" replace />;
  return <MemorySettingsPanel />;
}
