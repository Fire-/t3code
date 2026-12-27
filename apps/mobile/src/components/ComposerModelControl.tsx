import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import type { ModelOption } from "../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { View } from "react-native";
import { SymbolView } from "./ui/AppSymbol";
import { AppText as Text } from "./ui/AppText";
import { ComposerInlineControl } from "./ComposerToolbar";
import { ProviderIcon, ProviderInstanceIcon, providerInstanceNameLabel } from "./ProviderIcon";

export function ComposerModelControl(props: {
  readonly modelOption: ModelOption | null;
  readonly selection: ModelSelection | null;
  readonly provider: ProviderDriverKind | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
  readonly surfaceColor: string;
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly iconOnly?: boolean;
  /** The model runs private: its provider's telemetry and cloud sync are off for this thread. */
  readonly privateBadge?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const summary = props.provider
    ? buildTraitsTriggerDisplay(
        {
          descriptors,
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      ).label
    : "";
  const badge = props.modelOption?.providerBadge;
  const label = props.modelOption?.label ?? props.selection?.model ?? gt`Choose model`;
  const providerNameLabel = badge
    ? providerInstanceNameLabel({
        provider: props.modelOption?.providerDriver,
        iconUrl: props.modelOption?.providerIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const shortLabel = props.modelOption?.shortName ?? label;
  const privateLabel = props.privateBadge
    ? gt({ context: "badge on a model that runs privately" })`Private`
    : null;
  const suffixText = [providerNameLabel ? shortLabel : null, summary, privateLabel]
    .filter(Boolean)
    .join(" · ");
  const providerIcon = (size: number) =>
    badge?.showBadge ? (
      <ProviderInstanceIcon
        iconUrl={props.modelOption?.providerIconUrl}
        provider={props.modelOption?.providerDriver}
        displayName={badge.displayName}
        accentColor={badge.accentColor}
        badgeText={badge.initials}
        showBadge
        surfaceColor={props.surfaceColor}
        size={size}
      />
    ) : (
      <ProviderIcon
        iconUrl={props.modelOption?.providerIconUrl}
        provider={props.modelOption?.providerDriver}
        size={size}
      />
    );
  return (
    <ComposerInlineControl
      accessibilityLabel={[
        gt`Model and reasoning settings`,
        label,
        badge?.showBadge ? badge.displayName : null,
        summary,
        privateLabel,
      ]
        .filter(Boolean)
        .join(", ")}
      size={props.size}
      disabled={props.disabled}
      emphasized
      renderIcon={(size) =>
        props.privateBadge ? (
          <View>
            {providerIcon(size)}
            <View
              className="absolute -bottom-1 -right-1 rounded-full p-px"
              style={{ backgroundColor: props.surfaceColor }}
            >
              <SymbolView
                name={{ ios: "lock.fill", android: "lock" }}
                size={Math.round(size * 0.5)}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            </View>
          </View>
        ) : (
          providerIcon(size)
        )
      }
      label={providerNameLabel ?? shortLabel}
      labelEllipsizeMode={providerNameLabel ? "middle" : undefined}
      iconOnly={props.iconOnly}
      suffixWidth={providerNameLabel ? 96 : undefined}
      suffix={
        suffixText === "" ? undefined : (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {suffixText}
          </Text>
        )
      }
      maxWidth="100%"
      onPress={props.onPress}
    />
  );
}
