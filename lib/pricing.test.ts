import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheSavingsUsd, parseRateTable, priceUsage, type RateTable } from "./pricing";
import type { UsageTokenTotals } from "./types";

const totals = (usage: Partial<UsageTokenTotals>): UsageTokenTotals => ({
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  ...usage,
});

function cost(
  table: RateTable,
  model: string,
  usage: Partial<UsageTokenTotals>,
  cacheCreation1hTokens = 0,
): number {
  return priceUsage(table, {
    model,
    totals: totals(usage),
    reportedCostUsd: null,
    cacheCreation1hTokens,
  }).costUsd;
}

test("a prompt over a long-context threshold pays that tier's rates, counting cached input", () => {
  const table = parseRateTable({
    "small-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 10,
      cache_read_input_token_cost: 0.1,
      cache_creation_input_token_cost: 2,
      cache_creation_input_token_cost_above_1hr: 3,
      input_cost_per_token_above_100k_tokens: 5,
      output_cost_per_token_above_100k_tokens: 50,
      cache_read_input_token_cost_above_100k_tokens: 0.5,
      cache_creation_input_token_cost_above_100k_tokens: 6,
      cache_creation_input_token_cost_above_1hr_above_100k_tokens: 7,
    },
  });

  // A prompt exactly at the threshold stays on the base rates.
  assert.equal(cost(table, "small-model", { uncachedInputTokens: 100_000 }), 100_000);
  // Cached input and cache writes count toward the prompt size.
  assert.equal(
    cost(
      table,
      "small-model",
      { uncachedInputTokens: 1, cachedInputTokens: 90_000, cacheCreationTokens: 10_000, outputTokens: 2 },
      4_000,
    ),
    1 * 5 + 90_000 * 0.5 + 6_000 * 6 + 4_000 * 7 + 2 * 50,
  );
  assert.equal(
    cacheSavingsUsd(table, "small-model", totals({ cachedInputTokens: 200_000 })),
    200_000 * (5 - 0.5),
  );
});

test("long-context tiers keep base rates for omitted fields and use the highest threshold passed", () => {
  const table = parseRateTable({
    "tiered-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 10,
      cache_read_input_token_cost: 0.1,
      input_cost_per_token_above_128k_tokens: 2,
      input_cost_per_token_above_256k_tokens: 4,
      output_cost_per_token_above_256k_tokens: 40,
    },
  });

  assert.equal(
    cost(table, "tiered-model", { uncachedInputTokens: 200_000, cachedInputTokens: 10, outputTokens: 1 }),
    200_000 * 2 + 10 * 0.1 + 1 * 10,
  );
  assert.equal(
    cost(table, "tiered-model", { uncachedInputTokens: 300_000, outputTokens: 1 }),
    300_000 * 4 + 1 * 40,
  );
});

test("priority rates have their own long-context tiers", () => {
  const table = parseRateTable({
    "gpt-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 10,
      input_cost_per_token_above_272k_tokens: 2,
      input_cost_per_token_priority: 3,
      output_cost_per_token_priority: 30,
      input_cost_per_token_above_272k_tokens_priority: 6,
    },
  });

  assert.equal(cost(table, "gpt-model", { uncachedInputTokens: 300_000 }), 300_000 * 2);
  assert.equal(cost(table, "gpt-model-priority", { uncachedInputTokens: 272_000 }), 272_000 * 3);
  assert.equal(cost(table, "gpt-model-priority", { uncachedInputTokens: 300_000 }), 300_000 * 6);
});

test("bare Gemini models fall back to canonical gemini/ rates when reseller aliases conflict", () => {
  const table = parseRateTable({
    "gemini/gemini-4-carbon": {
      input_cost_per_token: 4,
      output_cost_per_token: 20,
      cache_read_input_token_cost: 0.2,
    },
    "gmi/google/gemini-4-carbon": {
      input_cost_per_token: 2,
      output_cost_per_token: 10,
      cache_read_input_token_cost: 0.1,
    },
    "databricks/gemini-4-carbon": {
      input_cost_per_token: 5,
      output_cost_per_token: 25,
      cache_read_input_token_cost: 0.25,
    },
  });

  // Bare `gemini-4-carbon` uses Google's canonical `gemini/` rate, while a
  // provider-qualified name keeps its own rate.
  assert.equal(cost(table, "gemini-4-carbon", { uncachedInputTokens: 10, cachedInputTokens: 100, outputTokens: 2 }), 10 * 4 + 100 * 0.2 + 2 * 20);
  assert.equal(cost(table, "databricks/gemini-4-carbon", { uncachedInputTokens: 10, outputTokens: 1 }), 10 * 5 + 25);
});
