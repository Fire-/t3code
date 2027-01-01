import {
  dictationModelLabel,
  EMPTY_DICTATION_TOTALS,
  summarizeDictationUsage,
  type DictationMeasure,
  type DictationModelTotals,
  type DictationTotals,
} from "@t3tools/client-runtime/state/dictation-usage";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import type { UsageSummaryInput } from "@t3tools/contracts/usage";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDayShort,
  formatHourShort,
} from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { msg, T, useGT, useLocale, useMessages, plural, part } from "gt-react";
import { useState, type PointerEvent } from "react";

import { cn } from "~/lib/utils";
import { useDictationUsage } from "../../state/usage";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { niceScale } from "./UsageProviderChart";
import { UsageShareBar } from "./UsageShareBar";

const MEASURES = [
  { value: "audioMs", label: msg("Minutes") },
  { value: "dictations", label: msg("Dictations") },
  { value: "words", label: msg("Words") },
] as const satisfies readonly { value: DictationMeasure; label: string }[];

const SPLIT_SHADES = [100, 65, 40, 22].map(
  (percent) => `color-mix(in oklab, var(--primary) ${percent}%, var(--background))`,
);

const MINUTE_MS = 60_000;

export function UsageDictationSection({
  window,
  environments,
  hour12,
}: {
  readonly window: UsageSummaryInput;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly hour12: boolean;
}) {
  const readable = environments.filter((environment) => environment.canReadDiagnostics);
  const reports = useDictationUsage(
    window,
    readable.map((environment) => environment.environmentId),
  );
  if (readable.length === 0) return null;
  return (
    <UsageDictationView window={window} environments={readable} reports={reports} hour12={hour12} />
  );
}

export function UsageDictationView({
  window,
  environments,
  reports,
  hour12,
}: {
  readonly window: UsageSummaryInput;
  readonly environments: readonly Pick<EnvironmentUsageStatus, "environmentId" | "label">[];
  readonly reports: ReturnType<typeof useDictationUsage>;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [measure, setMeasure] = useState<DictationMeasure>("audioMs");

  const summary = summarizeDictationUsage(
    reports.flatMap((report) => (report.usage === null ? [] : [report.usage])),
  );
  const loading = reports.some((report) => report.usage === null && !report.failed);
  const label = (environmentId: string) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? "";

  const formatMinutes = (audioMs: number) =>
    new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "minute",
      unitDisplay: "short",
      maximumFractionDigits: audioMs < 10 * MINUTE_MS ? 1 : 0,
    }).format(audioMs / MINUTE_MS);
  const format = (value: number) =>
    measure === "audioMs" ? formatMinutes(value) : formatCount(value, locale);
  const describe = (totals: DictationTotals) => {
    const dictations = formatCount(totals.dictations, locale);
    const words = formatCount(totals.words, locale);
    return [
      gt`${plural(
        { count: totals.dictations },
        { one: part`${{ dictations }} dictation`, other: part`${{ dictations }} dictations` },
      )}`,
      formatMinutes(totals.audioMs),
      gt`${plural(
        { count: totals.words },
        { one: part`${{ words }} word`, other: part`${{ words }} words` },
      )}`,
    ].join(" · ");
  };
  const segments = (split: readonly DictationModelTotals[]) =>
    split.map((entry, index) => ({
      label: entry.model === null ? msg("No cleanup") : dictationModelLabel(entry.model),
      value: entry[measure],
      color: SPLIT_SHADES[index % SPLIT_SHADES.length]!,
    }));

  return (
    <section aria-labelledby="usage-dictation" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="usage-dictation" className="text-sm font-medium text-foreground">
          <T>Dictation</T>
        </h2>
        <ToggleGroup
          aria-label={gt`Dictation chart measure`}
          variant="segmented"
          value={[measure]}
          onValueChange={(next) => {
            const chosen = MEASURES.find((option) => option.value === next[0]);
            if (chosen) setMeasure(chosen.value);
          }}
        >
          {MEASURES.map((option) => (
            <Toggle key={option.value} value={option.value}>
              {m(option.label)}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>

      {reports.map((report) =>
        report.failed || report.usage?.unsupported ? (
          <p key={report.environmentId} className="text-xs text-muted-foreground">
            {report.failed
              ? gt`${{ environment: label(report.environmentId) }}: could not report dictation.`
              : gt`Update ${{ environment: label(report.environmentId) }} to include its dictations.`}
          </p>
        ) : null,
      )}

      {loading && summary.totals.dictations === 0 ? (
        <Skeleton className="h-56" />
      ) : summary.totals.dictations === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No dictations in this window.</T>
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-3 gap-x-6">
            {[
              { name: gt`Dictations`, value: formatCount(summary.totals.dictations, locale) },
              { name: gt`Audio`, value: formatMinutes(summary.totals.audioMs) },
              { name: gt`Words`, value: formatCount(summary.totals.words, locale) },
            ].map((total) => (
              <div key={total.name} className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">{total.name}</dt>
                <dd className="text-base font-medium text-foreground tabular-nums">
                  {total.value}
                </dd>
              </div>
            ))}
          </dl>
          <DictationChart
            window={window}
            hour12={hour12}
            periods={summary.periods}
            measure={measure}
            describe={describe}
          />
          <div className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
            <UsageShareBar
              label={gt`By transcription model`}
              segments={segments(summary.models)}
              format={format}
            />
            <UsageShareBar
              label={gt`By cleanup model`}
              segments={segments(summary.cleanupModels)}
              format={format}
            />
          </div>
        </>
      )}
    </section>
  );
}

function DictationChart({
  window,
  hour12,
  periods,
  measure,
  describe,
}: {
  readonly window: UsageSummaryInput;
  readonly hour12: boolean;
  readonly periods: ReadonlyMap<string, DictationTotals>;
  readonly measure: DictationMeasure;
  readonly describe: (totals: DictationTotals) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [picked, setPicked] = useState<string | null>(null);
  const hourly = window.resolution === "hour";
  const keys = hourly
    ? enumerateHourStarts(window.sinceTime ?? "", window.untilTime ?? "")
    : enumerateDays(window.sinceDay, window.untilDay);
  const valueOf = (key: string) => {
    const value = periods.get(key)?.[measure] ?? 0;
    return measure === "audioMs" ? value / MINUTE_MS : value;
  };
  const scale = niceScale(Math.max(0, ...keys.map(valueOf)), 4, measure === "audioMs" ? 0.1 : 1);
  const active =
    picked !== null && keys.includes(picked)
      ? picked
      : (keys.findLast((key) => periods.has(key)) ?? keys.at(-1));
  const name = (key: string) => {
    if (!hourly) return formatDayShort(key, locale);
    return window.untilTime === undefined
      ? formatHourShort(key, window.timeZone, hour12, locale)
      : formatRelativeHourShort(key, window.untilTime, window.timeZone, hour12, m, locale);
  };
  const tickFormat = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  });

  // Touch has no hover, so a tap or a drag across the plot picks the nearest bar.
  const pick = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width === 0) return;
    const index = Math.floor(((event.clientX - bounds.left) / bounds.width) * keys.length);
    setPicked(keys[Math.min(keys.length - 1, Math.max(0, index))] ?? null);
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {active === undefined ? null : (
        <p aria-live="polite" className="text-xs text-muted-foreground tabular-nums">
          <span className="text-foreground">{name(active)}</span>
          {" · "}
          {describe(periods.get(active) ?? EMPTY_DICTATION_TOTALS)}
        </p>
      )}
      <div className="flex gap-2 pt-2">
        <div aria-hidden className="relative h-56 w-14 shrink-0">
          {scale.ticks.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
              style={{ bottom: `${scale.max === 0 ? 0 : (tick / scale.max) * 100}%` }}
            >
              {tickFormat.format(tick)}
            </span>
          ))}
        </div>
        <div
          aria-hidden
          data-testid="dictation-plot"
          className="relative h-56 min-w-0 flex-1 touch-pan-y"
          onPointerDown={pick}
          onPointerMove={pick}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setPicked(null);
          }}
        >
          {scale.ticks.map((tick) => (
            <div
              key={tick}
              className="absolute inset-x-0 border-t border-border"
              style={{ bottom: `${scale.max === 0 ? 0 : (tick / scale.max) * 100}%` }}
            />
          ))}
          <div className="relative flex h-full gap-px">
            {keys.map((key) => (
              <div
                key={key}
                className={cn(
                  "flex h-full min-w-0 flex-1 items-end justify-center",
                  key === active && "bg-muted",
                )}
              >
                {valueOf(key) > 0 ? (
                  <div
                    className={cn(
                      "min-h-0.5 w-full max-w-8 rounded-t-xs",
                      key === active ? "bg-primary" : "bg-primary/60",
                    )}
                    style={{ height: `${(valueOf(key) / scale.max) * 100}%` }}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div
        aria-hidden
        className="flex justify-between pl-16 text-3xs text-muted-foreground uppercase"
      >
        {[keys[0], keys[Math.floor(keys.length / 2)], keys.at(-1)].map((key, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- three fixed axis positions
          <span key={index}>
            {key === undefined
              ? ""
              : hourly
                ? formatHourShort(key, window.timeZone, hour12, locale)
                : formatDayShort(key, locale)}
          </span>
        ))}
      </div>
      {/* The plot is pointer-only; this carries the same figures for screen readers. */}
      <div className="sr-only">
        <table>
          <caption>{gt`Dictation over time`}</caption>
          <tbody>
            {keys.map((key) => (
              <tr key={key}>
                <th scope="row">{name(key)}</th>
                <td>{describe(periods.get(key) ?? EMPTY_DICTATION_TOTALS)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
