import type { UsageCostSource, UsageRecord, UsageTokenTotals } from "./types";

export interface ModelRate {
  inputCostPerToken: number;
  outputCostPerToken: number;
  cacheReadCostPerToken: number;
  cacheCreationCostPerToken: number;
  cacheCreation1hCostPerToken: number;
}

export type RateTable = Map<string, ModelRate>;

interface LiteLlmEntry {
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
  cache_creation_input_token_cost?: unknown;
  cache_creation_input_token_cost_above_1hr?: unknown;
  input_cost_per_token_priority?: unknown;
  output_cost_per_token_priority?: unknown;
  cache_read_input_token_cost_priority?: unknown;
  cache_creation_input_token_cost_priority?: unknown;
}

function nonNegativeFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function fullModelName(model: string): string {
  return model.trim().toLowerCase();
}

export function normalizeModelName(model: string): string {
  const trimmed = fullModelName(model);
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/** Local/non-billed Claude placeholders — drop from usage entirely. */
export function isIgnoredUsageModel(model: string): boolean {
  const normalized = normalizeModelName(model);
  return normalized === "synthetic" || normalized === "<synthetic>";
}

function modelRate(
  inputCost: unknown,
  outputCost: unknown,
  cacheReadCost: unknown,
  cacheCreationCost: unknown,
  cacheCreation1hCost?: unknown,
): ModelRate | null {
  const input = nonNegativeFiniteNumber(inputCost);
  const output = nonNegativeFiniteNumber(outputCost);
  if (input === null || output === null) return null;
  const cacheCreation = nonNegativeFiniteNumber(cacheCreationCost) ?? input;
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: nonNegativeFiniteNumber(cacheReadCost) ?? input,
    cacheCreationCostPerToken: cacheCreation,
    cacheCreation1hCostPerToken: nonNegativeFiniteNumber(cacheCreation1hCost) ?? cacheCreation,
  };
}

export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  const entries: Array<{ name: string; rate: ModelRate }> = [];
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const normalizedName = fullModelName(name);
    if (normalizedName.length === 0) continue;
    const standard = modelRate(
      entry.input_cost_per_token,
      entry.output_cost_per_token,
      entry.cache_read_input_token_cost,
      entry.cache_creation_input_token_cost,
      entry.cache_creation_input_token_cost_above_1hr,
    );
    if (!standard) continue;
    entries.push({ name: normalizedName, rate: standard });
    // OpenAI's priority tier, priced as a `<model>-priority` pseudo-model.
    const priority = modelRate(
      entry.input_cost_per_token_priority,
      entry.output_cost_per_token_priority,
      entry.cache_read_input_token_cost_priority,
      entry.cache_creation_input_token_cost_priority,
    );
    if (priority) entries.push({ name: `${normalizedName}-priority`, rate: priority });
  }

  // Keep provider-qualified rates distinct. A suffix alias is only safe when
  // LiteLLM has one rate for it (or a bare entry specifies the default).
  for (const { name, rate } of entries) table.set(name, rate);
  const aliases = new Map<string, ModelRate | null>();
  for (const { name, rate } of entries) {
    const alias = normalizeModelName(name);
    if (alias === name || table.has(alias)) continue;
    const existing = aliases.get(alias);
    if (existing === undefined) {
      aliases.set(alias, rate);
    } else if (
      existing !== null &&
      (existing.inputCostPerToken !== rate.inputCostPerToken ||
        existing.outputCostPerToken !== rate.outputCostPerToken ||
        existing.cacheReadCostPerToken !== rate.cacheReadCostPerToken ||
        existing.cacheCreationCostPerToken !== rate.cacheCreationCostPerToken ||
        existing.cacheCreation1hCostPerToken !== rate.cacheCreation1hCostPerToken)
    ) {
      aliases.set(alias, null);
    }
  }
  for (const [alias, rate] of aliases) {
    if (rate !== null) table.set(alias, rate);
  }
  return table;
}

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  const full = fullModelName(model);
  const normalized = normalizeModelName(full);
  if (full.length === 0 || UNPRICEABLE_MODELS.has(normalized)) {
    return null;
  }
  return table.get(full) ?? table.get(normalized) ?? null;
}

function validTotals(totals: UsageTokenTotals): boolean {
  return Object.values(totals).every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  );
}

export function priceUsage(
  table: RateTable,
  {
    model,
    totals,
    reportedCostUsd,
    cacheCreation1hTokens = 0,
  }: Pick<UsageRecord, "model" | "totals" | "reportedCostUsd" | "cacheCreation1hTokens">,
): { costUsd: number; costSource: UsageCostSource } {
  if (
    reportedCostUsd !== null &&
    Number.isFinite(reportedCostUsd) &&
    reportedCostUsd >= 0 &&
    reportedCostUsd <= Number.MAX_SAFE_INTEGER
  ) {
    return { costUsd: reportedCostUsd, costSource: "providerReported" };
  }
  if (!validTotals(totals)) return { costUsd: 0, costSource: "unpriced" };
  const rate = lookupRate(table, model);
  if (rate === null) return { costUsd: 0, costSource: "unpriced" };
  const costUsd =
    totals.uncachedInputTokens * rate.inputCostPerToken +
    totals.cachedInputTokens * rate.cacheReadCostPerToken +
    (totals.cacheCreationTokens - cacheCreation1hTokens) * rate.cacheCreationCostPerToken +
    cacheCreation1hTokens * rate.cacheCreation1hCostPerToken +
    totals.outputTokens * rate.outputCostPerToken;
  if (!Number.isFinite(costUsd) || costUsd < 0) {
    return { costUsd: 0, costSource: "unpriced" };
  }
  return { costUsd, costSource: "modelPriced" };
}

export function cacheSavingsUsd(
  table: RateTable,
  model: string,
  totals: UsageTokenTotals,
): number {
  if (!validTotals(totals)) return 0;
  const rate = lookupRate(table, model);
  if (rate === null) return 0;
  const savings =
    totals.cachedInputTokens *
    (rate.inputCostPerToken - rate.cacheReadCostPerToken);
  return Number.isFinite(savings) && savings >= 0 ? savings : 0;
}

export const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
