import { mergedUsageSchema } from "../../lib/rpc-schema";
import type { MergedUsage, ThreadTotals } from "../../lib/types";

export interface UsageQuery {
  timeZone: string;
  sinceDay: string;
  untilDay: string;
  excludeMachineIds: readonly string[];
}

/** The latest usage for one query, plus the latest thread-resolved rows. */
export interface CachedUsage {
  data: MergedUsage;
  fetchedAtMs: number;
  /** Rows matched to bb threads, kept across plain refreshes. */
  threads: { rows: ThreadTotals[]; fetchedAtMs: number } | null;
}

/** Revisiting a view within this long reuses it without asking the server. */
export const USAGE_FRESH_MS = 15_000;
const MAX_MEMORY_ENTRIES = 12;
const STORAGE_KEY = "bb-usage-page:last-usage:v1";

/** Survives remounts of the page within one app session. */
const memory = new Map<string, CachedUsage>();

export function usageQueryKey(query: UsageQuery): string {
  return JSON.stringify([
    query.timeZone,
    query.sinceDay,
    query.untilDay,
    [...query.excludeMachineIds].sort(),
  ]);
}

export function readCachedUsage(key: string): CachedUsage | null {
  const cached = memory.get(key);
  if (cached) return cached;
  const stored = readStored(key);
  if (stored) memory.set(key, stored);
  return stored;
}

export function writeCachedUsage(
  key: string,
  data: MergedUsage,
  withThreads: boolean,
): CachedUsage {
  const now = Date.now();
  const entry: CachedUsage = {
    data,
    fetchedAtMs: now,
    threads: withThreads
      ? { rows: data.threads, fetchedAtMs: now }
      : (memory.get(key)?.threads ?? null),
  };
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > MAX_MEMORY_ENTRIES) {
    memory.delete(memory.keys().next().value!);
  }
  writeStored(key, entry);
  return entry;
}

/** Settings changed what the server returns; nothing cached still applies. */
export function clearCachedUsage(): void {
  memory.clear();
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Storage unavailable.
  }
}

/**
 * Only the most recent view is stored, without its per-session rows, so a
 * cold open paints immediately while keeping the stored copy small.
 */
function writeStored(key: string, entry: CachedUsage): void {
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        key,
        fetchedAtMs: entry.fetchedAtMs,
        data: { ...entry.data, threads: [] },
      }),
    );
  } catch {
    // Storage full or unavailable; the in-memory copy still works.
  }
}

function readStored(key: string): CachedUsage | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as { key?: unknown; fetchedAtMs?: unknown; data?: unknown };
    if (stored.key !== key || typeof stored.fetchedAtMs !== "number") return null;
    // A copy written by an older version may no longer match the page.
    const data = mergedUsageSchema.safeParse(stored.data);
    if (!data.success) return null;
    return { data: data.data as MergedUsage, fetchedAtMs: stored.fetchedAtMs, threads: null };
  } catch {
    return null;
  }
}
