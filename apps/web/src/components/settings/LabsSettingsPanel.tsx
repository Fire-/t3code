import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { hiddenSettingInUse, hiddenSettingsVisible } from "@t3tools/client-runtime/hidden-settings";
import { guestSharePublicBaseUrlOrigin } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrationStatus,
} from "~/hooks/useSettings";
import { isMacPlatform } from "~/lib/utils";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import { threadPopoutsSupported } from "~/threadPopoutStore";
import { useNotificationMode } from "./useNotificationMode";

export function LabsSettingsPanel() {
  const subsection = useSettingsSubsection();
  return (
    <SettingsPageContainer banner={<LabsNotice />}>
      <SettingsSection {...subsection("beta")}>
        <ThreadGroupsRow />
        <BroadcastModeRow />
        {threadPopoutsSupported ? <ThreadPopoutWindowsRow /> : null}
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <WorkflowsRow />
        <BackgroundCompactionRow />
        {isElectron && !isMacPlatform(navigator.platform) ? <KeepRunningInTrayRow /> : null}
        <DeleteOldToolCallsRow />
      </SettingsSection>
      <HiddenSettingsSection />
    </SettingsPageContainer>
  );
}

function HiddenSettingsSection() {
  const subsection = useSettingsSubsection();
  const visible = useClientSettings(hiddenSettingsVisible);
  const canHide = useClientSettings((settings) => !hiddenSettingInUse(settings));
  if (!visible) return null;
  return (
    <SettingsSection
      {...subsection("hidden-settings")}
      headerAction={
        canHide ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void updateClientSettings({ hiddenSettingsUnlocked: false })}
          >
            <T>Hide again</T>
          </Button>
        ) : null
      }
    >
      <FoldBackgroundUpdatesRow />
    </SettingsSection>
  );
}

function LabsNotice() {
  const gt = useGT();
  const hydrationStatus = useClientSettingsHydrationStatus();
  const dismissed = useClientSettings((settings) => settings.labsWarningAccepted);
  if (hydrationStatus === "pending" || dismissed) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>These are EXPERIMENTAL features.</T>
      </AlertTitle>
      <AlertDescription>
        <T>Things here can break, change and disappear at any point</T>
      </AlertDescription>
      <AlertAction>
        <Button
          aria-label={gt`Dismiss`}
          onClick={() => void updateClientSettings({ labsWarningAccepted: true })}
          size="icon-xs"
          variant="ghost-muted"
        >
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
}

function ThreadGroupsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-groups")}
      settingKeys={["threadGroupsEnabled"]}
      description={gt`Group related threads together in the sidebar.`}
      control={
        <ScopedSwitch
          settingKeys={["threadGroupsEnabled"]}
          checked={settings.threadGroupsEnabled}
          onCheckedChange={(checked) => updateSettings({ threadGroupsEnabled: Boolean(checked) })}
          aria-label={gt`Thread groups`}
        />
      }
    />
  );
}

function BroadcastModeRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("broadcast-mode")}
      devicePreference
      description={gt`Mask emails, IP addresses, and API keys on screen.`}
      control={
        <Switch
          checked={settings.broadcastMode}
          onCheckedChange={(broadcastMode) => updateSettings({ broadcastMode })}
          aria-label={searchableSetting("broadcast-mode").title}
        />
      }
    />
  );
}

function KeepRunningInTrayRow() {
  const searchableSetting = useSearchableSetting();
  const { mode, setMode, requesting, permissionMessage } = useNotificationMode();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("keep-running-in-tray")}
      devicePreference
      description={
        navigator.platform.toLowerCase().includes("linux")
          ? gt`Keep T3 Code in the system tray when closed. Quits normally if no tray exists.`
          : gt`Keep T3 Code in the system tray when closed so agents stay active.`
      }
      status={permissionMessage}
      control={
        <>
          {settings.keepRunningInTray && !hasDesktopNotifications(mode) ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={requesting}
              onClick={() =>
                void setMode(
                  hasNotificationSound(mode) ? "notifications-and-sound" : "notifications",
                )
              }
            >
              <T>Turn on notifications</T>
            </Button>
          ) : null}
          <Switch
            checked={settings.keepRunningInTray}
            onCheckedChange={(checked) => updateSettings({ keepRunningInTray: Boolean(checked) })}
            aria-label={gt`Keep running in tray`}
          />
        </>
      }
    />
  );
}

function ThreadPopoutWindowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("thread-popout-windows")}
      devicePreference
      description={gt`Open any thread in its own window from the header or right-click menu.`}
      control={
        <Switch
          checked={settings.threadPopoutWindowsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ threadPopoutWindowsEnabled: Boolean(checked) })
          }
          aria-label={gt`Thread pop-out windows`}
        />
      }
    />
  );
}

function FoldBackgroundUpdatesRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("fold-background-updates")}
      devicePreference
      description={gt`Collapse short subagent and PR updates once a newer reply arrives.`}
      control={
        <Switch
          checked={settings.foldBackgroundUpdates}
          onCheckedChange={(checked) => updateSettings({ foldBackgroundUpdates: Boolean(checked) })}
          aria-label={gt`Fold background updates`}
        />
      }
    />
  );
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const publicBaseUrl = useScopedSettings((settings) => settings.guestSharePublicBaseUrl);
  return (
    <GuestLinksSignInGate
      isSignedIn={isSignedIn}
      publicBaseUrl={publicBaseUrl}
      onSignIn={openAuthPrompt}
    >
      <GuestLinksRow />
    </GuestLinksSignInGate>
  );
}

export function GuestLinksSignInGate({
  isSignedIn,
  publicBaseUrl,
  onSignIn,
  children,
}: {
  readonly isSignedIn: boolean | undefined;
  readonly publicBaseUrl: string | null;
  readonly onSignIn: () => void;
  readonly children: ReactNode;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  // `isSignedIn` is undefined until Clerk loads. A configured address works without T3 Connect.
  if (isSignedIn !== false || publicBaseUrl != null) return children;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={gt`Let guests watch and suggest messages. Sign in to T3 Connect or set a public link address to enable.`}
      control={
        <Button size="sm" variant="outline" onClick={onSignIn}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect or the owner's own address below, so a policy that turns
  // Connect off turns off only the Connect path.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={gt`Let guests watch and suggest messages.`}
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={gt`Guest links`}
        />
      }
    >
      <GuestLinksAddressRow />
    </SettingsRow>
  );
}

/** The HTTPS address guest links point at when this machine does not use T3 Connect. */
function GuestLinksAddressRow() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["guestSharePublicBaseUrl"]);
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const field = useGuestLinksAddressField({
    committed: settings.guestSharePublicBaseUrl,
    mixed,
    onCommit: (guestSharePublicBaseUrl) => updateSettings({ guestSharePublicBaseUrl }),
  });
  return (
    <SettingsRow
      serverScoped
      className="px-0 py-2 sm:px-0"
      {...searchableSetting("guest-links-address")}
      settingKeys={["guestSharePublicBaseUrl"]}
      title={gt`Public link address`}
      description={gt`Your own HTTPS address for this machine, such as https://t3.example.com, from a tunnel or reverse proxy you run. Links point at it instead of T3 Connect; changing or clearing it stops current links.`}
      status={field.status}
      resetAction={field.resetAction}
      control={field.control}
    />
  );
}

/** The address box, its problem message and its reset, apart from the row that hosts them. */
export function useGuestLinksAddressField({
  committed,
  mixed,
  onCommit,
}: {
  readonly committed: string | null;
  readonly mixed: boolean;
  readonly onCommit: (origin: string | null) => void;
}) {
  const gt = useGT();
  // The problem belongs to the value in the box, so it hides once the committed value moves on.
  const [problem, setProblem] = useState<{
    readonly forCommitted: string | null;
    readonly message: string;
  } | null>(null);
  const problemMessage = problem?.forCommitted === (committed ?? null) ? problem.message : null;
  return {
    status:
      problemMessage === null ? undefined : (
        <p role="alert" className="text-destructive text-xs">
          {problemMessage}
        </p>
      ),
    resetAction:
      mixed || committed !== null ? (
        <SettingResetButton
          ariaLabel={gt`public link address`}
          onClick={() => {
            setProblem(null);
            onCommit(null);
          }}
        />
      ) : null,
    control: (
      <Input
        key={`${mixed}:${committed ?? ""}`}
        aria-label={gt`Public link address`}
        autoCapitalize="none"
        spellCheck={false}
        type="url"
        placeholder={mixed ? gt`Mixed` : "https://t3.example.com"}
        defaultValue={mixed ? "" : (committed ?? "")}
        onBlur={(event) => {
          if (mixed) return;
          const value = event.target.value.trim();
          if (value === "") {
            setProblem(null);
            if (committed !== null) onCommit(null);
            return;
          }
          // The server's schema stays the authority; this catches the same shapes before the
          // round trip and shows its answer in the toast the writer already raises.
          const origin = guestSharePublicBaseUrlOrigin(value);
          if (origin === null) {
            setProblem({
              forCommitted: committed ?? null,
              message: gt`Enter an HTTPS address with no path, such as https://t3.example.com.`,
            });
            return;
          }
          setProblem(null);
          if (origin !== committed) onCommit(origin);
        }}
      />
    ),
  };
}

function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt`Run workflows from this server's workflows folder via the command palette.`}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt`Workflows`}
        />
      }
    />
  );
}

function BackgroundCompactionRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("background-compaction-beta")}
      settingKeys={["backgroundCompactionEnabled"]}
      description={m(backgroundCompactionDescription)}
      control={
        <ScopedSwitch
          settingKeys={["backgroundCompactionEnabled"]}
          checked={settings.backgroundCompactionEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ backgroundCompactionEnabled: Boolean(checked) })
          }
          aria-label={gt`Background compaction`}
        />
      }
    />
  );
}

function DeleteOldToolCallsRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.deleteOldToolCalls !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("delete-old-tool-calls")}
      settingKeys={["deleteOldToolCalls"]}
      description={gt`Permanently delete outdated tool calls from old threads.`}
      control={
        <ScopedSwitch
          settingKeys={["deleteOldToolCalls"]}
          checked={settings.deleteOldToolCalls}
          onCheckedChange={(checked) => updateSettings({ deleteOldToolCalls: Boolean(checked) })}
          aria-label={gt`Delete old tool calls`}
        />
      }
    />
  );
}
