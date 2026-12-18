import type { UsageCostSource, UsageRecord, UsageTokenTotals } from "./types";

export interface TokenRates {
  inputCostPerToken: number;
  outputCostPerToken: number;
  cacheReadCostPerToken: number;
  cacheCreationCostPerToken: number;
  cacheCreation1hCostPerToken: number;
}

/** Rates that replace the base rates once a prompt exceeds `aboveTokens`. */
export interface LongContextRates extends TokenRates {
  aboveTokens: number;
}

export interface ModelRate extends TokenRates {
  /** Long-context tiers, by ascending threshold. */
  longContext: readonly LongContextRates[];
}

export type RateTable = Map<string, ModelRate>;

type LiteLlmEntry = Record<string, unknown>;

/** LiteLLM's suffix for a service tier: standard, or OpenAI's priority tier. */
type ServiceTier = "" | "_priority";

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

/**
 * One tier's rates from LiteLLM fields named `<field><tier><service>`, such as
 * `input_cost_per_token_above_272k_tokens_priority`. A long-context tier
 * keeps the base rate for any field it omits.
 */
function tokenRates(
  entry: LiteLlmEntry,
  tier: string,
  service: ServiceTier,
  base?: TokenRates,
): TokenRates | null {
  const cost = (field: string) => nonNegativeFiniteNumber(entry[`${field}${tier}${service}`]);
  const input = cost("input_cost_per_token");
  const output = cost("output_cost_per_token") ?? base?.outputCostPerToken ?? null;
  if (input === null || output === null) return null;
  const cacheCreation =
    cost("cache_creation_input_token_cost") ?? base?.cacheCreationCostPerToken ?? input;
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken:
      cost("cache_read_input_token_cost") ?? base?.cacheReadCostPerToken ?? input,
    cacheCreationCostPerToken: cacheCreation,
    cacheCreation1hCostPerToken:
      cost("cache_creation_input_token_cost_above_1hr") ??
      base?.cacheCreation1hCostPerToken ??
      cacheCreation,
  };
}

const LONG_CONTEXT_INPUT_FIELD =
  /^input_cost_per_token(?<tier>_above_(?<thousands>\d+)k_tokens)(?<service>.*)$/u;

function modelRate(entry: LiteLlmEntry, service: ServiceTier): ModelRate | null {
  const base = tokenRates(entry, "", service);
  if (!base) return null;
  const longContext: LongContextRates[] = [];
  for (const field of Object.keys(entry)) {
    const groups = LONG_CONTEXT_INPUT_FIELD.exec(field)?.groups;
    if (!groups || groups.service !== service) continue;
    const rates = tokenRates(entry, groups.tier, service, base);
    if (rates) longContext.push({ aboveTokens: Number(groups.thousands) * 1000, ...rates });
  }
  longContext.sort((a, b) => a.aboveTokens - b.aboveTokens);
  return { ...base, longContext };
}

function tokenRatesKey(rates: TokenRates): string {
  return `${rates.inputCostPerToken}:${rates.outputCostPerToken}:${rates.cacheReadCostPerToken}:${rates.cacheCreationCostPerToken}:${rates.cacheCreation1hCostPerToken}`;
}

/** Every price in a rate, for equality checks and cache keys. */
export function rateKey(rate: ModelRate): string {
  return [
    tokenRatesKey(rate),
    ...rate.longContext.map((tier) => `>${tier.aboveTokens}:${tokenRatesKey(tier)}`),
  ].join("|");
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
    const standard = modelRate(entry, "");
    if (!standard) continue;
    entries.push({ name: normalizedName, rate: standard });
    // OpenAI's priority tier, priced as a `<model>-priority` pseudo-model.
    const priority = modelRate(entry, "_priority");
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
    } else if (existing !== null && rateKey(existing) !== rateKey(rate)) {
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
  return (
    table.get(full) ??
    table.get(normalized) ??
    // LiteLLM lists several Gemini 4 models only under provider-prefixed keys,
    // where third-party resellers have differing rates and block the bare alias.
    // Fall back to Google's canonical `gemini/<model>` entry for bare Gemini names.
    (full === normalized && normalized.startsWith("gemini-")
      ? table.get(`gemini/${normalized}`)
      : undefined) ??
    null
  );
}

function validTotals(totals: UsageTokenTotals): boolean {
  return Object.values(totals).every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  );
}

/**
 * The rates one request pays, or null when its model or totals cannot be
 * priced. A prompt (uncached, cached, and cache-write input) longer than a
 * long-context threshold pays the highest such tier's rates.
 */
function requestRates(
  table: RateTable,
  model: string,
  totals: UsageTokenTotals,
): TokenRates | null {
  if (!validTotals(totals)) return null;
  const base = lookupRate(table, model);
  if (base === null) return null;
  const promptTokens =
    totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
  let rates: TokenRates = base;
  for (const tier of base.longContext) {
    if (promptTokens > tier.aboveTokens) rates = tier;
  }
  return rates;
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
  const rate = requestRates(table, model, totals);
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
  const rate = requestRates(table, model, totals);
  if (rate === null) return 0;
  const savings =
    totals.cachedInputTokens *
    (rate.inputCostPerToken - rate.cacheReadCostPerToken);
  return Number.isFinite(savings) && savings >= 0 ? savings : 0;
}

export const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
