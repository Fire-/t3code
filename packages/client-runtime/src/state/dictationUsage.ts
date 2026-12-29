import type { DictationUsage } from "@t3tools/contracts/dictation";

export interface DictationTotals {
  readonly dictations: number;
  readonly audioMs: number;
  readonly words: number;
}

export type DictationMeasure = keyof DictationTotals;

export interface DictationModelTotals extends DictationTotals {
  /** Null in the cleanup split for dictations no model cleaned up. */
  readonly model: string | null;
}

export const EMPTY_DICTATION_TOTALS: DictationTotals = { dictations: 0, audioMs: 0, words: 0 };

const add = (totals: DictationTotals | undefined, more: DictationTotals): DictationTotals => ({
  dictations: (totals?.dictations ?? 0) + more.dictations,
  audioMs: (totals?.audioMs ?? 0) + more.audioMs,
  words: (totals?.words ?? 0) + more.words,
});

const bySize = (split: Map<string | null, DictationTotals>): ReadonlyArray<DictationModelTotals> =>
  [...split].map(([model, totals]) => ({ model, ...totals })).sort((a, b) => b.audioMs - a.audioMs);

/** Sums the answers of every environment. Periods are keyed by hour start or day. */
export function summarizeDictationUsage(usages: Iterable<DictationUsage>) {
  let totals = EMPTY_DICTATION_TOTALS;
  const periods = new Map<string, DictationTotals>();
  const models = new Map<string | null, DictationTotals>();
  const cleanupModels = new Map<string | null, DictationTotals>();
  for (const usage of usages) {
    for (const bucket of usage.buckets) {
      const period = bucket.hourStart ?? bucket.day;
      totals = add(totals, bucket);
      periods.set(period, add(periods.get(period), bucket));
      models.set(bucket.model, add(models.get(bucket.model), bucket));
      cleanupModels.set(bucket.cleanupModel, add(cleanupModels.get(bucket.cleanupModel), bucket));
    }
  }
  return { totals, periods, models: bySize(models), cleanupModels: bySize(cleanupModels) };
}

/** A local speech model's id without its publisher and file format. */
export function dictationModelLabel(model: string): string {
  return model.replace(/^handy-computer\//, "").replace(/-gguf$/i, "");
}
