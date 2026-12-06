import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { PREFERENCES_CHANNEL } from "../../lib/preferences";
import { USAGE_UPDATED_CHANNEL, type MergedUsage } from "../../lib/types";
import {
  clearCachedUsage,
  readCachedUsage,
  usageQueryKey,
  USAGE_FRESH_MS,
  writeCachedUsage,
  type CachedUsage,
  type UsageQuery,
} from "./usage-cache";

export interface UsageState {
  /** Usage for the request, possibly from cache while a refresh runs. */
  usage: MergedUsage | null;
  /** Whether `usage.threads` is matched to bb threads. */
  threadsResolved: boolean;
  error: string | null;
  refreshing: boolean;
  /** Rescan from scratch, bypassing every cache. */
  refresh(): void;
}

/**
 * Usage for one window and machine selection. Cached views show at once and
 * are revalidated unless fetched in the last few seconds; settings changes and
 * background scans from other machines revalidate automatically.
 */
export function useUsage(query: UsageQuery, includeThreads: boolean): UsageState {
  const rpc = useRpc<typeof rpcContract>();
  const queryKey = usageQueryKey(query);
  const [cached, setCached] = useState<{ key: string; entry: CachedUsage } | null>(() => {
    const entry = readCachedUsage(queryKey);
    return entry ? { key: queryKey, entry } : null;
  });
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const forceRef = useRef(false);
  /** Ask the server even when the shown view was fetched moments ago. */
  const revalidateRef = useRef(false);

  const revalidate = useCallback(() => {
    revalidateRef.current = true;
    setReloadKey((value) => value + 1);
  }, []);
  const refresh = useCallback(() => {
    forceRef.current = true;
    setReloadKey((value) => value + 1);
  }, []);

  useRealtime(PREFERENCES_CHANNEL, () => {
    // Enabled providers and folders change every total.
    clearCachedUsage();
    revalidate();
  });
  useRealtime(USAGE_UPDATED_CHANNEL, revalidate);

  // A view of another window or machine set is never shown as this one.
  const entry = cached?.key === queryKey ? cached.entry : readCachedUsage(queryKey);
  const usage = useMemo<MergedUsage | null>(
    () =>
      !entry
        ? null
        : includeThreads && entry.threads
          ? { ...entry.data, threads: entry.threads.rows }
          : entry.data,
    [entry, includeThreads],
  );

  useEffect(() => {
    let cancelled = false;
    let settled = false;
    const force = forceRef.current;
    const revalidating = revalidateRef.current;
    // Consume these for this request; if cleanup cancels before settle, put
    // them back so Strict Mode / rapid toggles still refresh once.
    forceRef.current = false;
    revalidateRef.current = false;
    setError(null);

    const current = readCachedUsage(queryKey);
    const fetchedAtMs = includeThreads ? current?.threads?.fetchedAtMs : current?.fetchedAtMs;
    if (
      !force &&
      !revalidating &&
      fetchedAtMs !== undefined &&
      Date.now() - fetchedAtMs < USAGE_FRESH_MS
    ) {
      setRefreshing(false);
      return;
    }

    setRefreshing(true);
    void rpc
      .call("getUsage", {
        timeZone: query.timeZone,
        sinceDay: query.sinceDay,
        untilDay: query.untilDay,
        force,
        includeThreads,
        ...(query.excludeMachineIds.length > 0
          ? { excludeMachineIds: [...query.excludeMachineIds] }
          : {}),
      })
      .then((result) => {
        settled = true;
        // Cache even a superseded result: it is still the newest for its view.
        const next = writeCachedUsage(queryKey, result, includeThreads);
        if (!cancelled) {
          setCached({ key: queryKey, entry: next });
          setRefreshing(false);
        }
      })
      .catch((err: unknown) => {
        settled = true;
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setRefreshing(false);
        }
      });
    return () => {
      cancelled = true;
      if (!settled) {
        if (force) forceRef.current = true;
        if (revalidating) revalidateRef.current = true;
      }
    };
    // `queryKey` stands for every field of `query`.
  }, [rpc, reloadKey, queryKey, includeThreads]);

  return {
    usage,
    threadsResolved: includeThreads && entry?.threads != null,
    error,
    refreshing,
    refresh,
  };
}
