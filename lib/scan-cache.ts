import { isPathWithin } from "./host-path";
import { isValidDay } from "./format";
import type {
  UsageBucket,
  UsageProviderKind,
  UsageRecord,
  UsageSource,
  UsageSummary,
  UsageTokenTotals,
} from "./types";

/**
 * Bump when parse / filter semantics change so durable entries are discarded.
 * v2: ignore `<synthetic>`; Codex fork suppression is subagent-only.
 * v3: suppress copied history for any `forked_from_id` (not just subagent spawn).
 * v4: include ctime in file identity to reject same-size rewrites with mtime restored.
 * v5: Codex adjacent-only signature dedupe; Claude structured dedupe keys;
 *     reject malformed Codex cache splits.
 * v6: persist workspace cwd / projectPath on each record.
 * v7: retain saved session titles.
 * v8: Claude 1-hour cache writes and fork-copy markers.
 */
export const USAGE_SCAN_CACHE_VERSION = 8 as const;

/**
 * v4: homogeneous pricing-source buckets; v5: include projectPath;
 * v6: Cursor; v7: Cursor auth path; v8: OpenCode; v9: per-session buckets and titles;
 * v14: Claude fork dedupe and 1-hour cache-write pricing.
 */
export const USAGE_BASE_CACHE_VERSION = 14 as const;

export interface CachedFile {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  provider: UsageProviderKind;
  records: UsageRecord[];
}

export type ScanCache = Map<string, CachedFile>;

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  projectIndex: number,
  sessionTitle: string,
  cacheCreation1hTokens: number,
  forkCopy: 0 | 1,
];

interface SerializedFile {
  s: number;
  m: number;
  c: number;
  p: UsageProviderKind;
  r: readonly SerializedRecord[];
}

interface SerializedCache {
  version: number;
  models: readonly string[];
  sessions: readonly string[];
  paths: readonly string[];
  files: Readonly<Record<string, SerializedFile>>;
}

function intern(
  table: string[],
  index: Map<string, number>,
  value: string,
): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

export function encodeScanCache(cache: ScanCache): SerializedCache {
  const models: string[] = [];
  const sessions: string[] = [];
  const paths: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessionIndex = new Map<string, number>();
  const pathIndex = new Map<string, number>();
  const files: Record<string, SerializedFile> = {};

  for (const [path, entry] of cache) {
    files[path] = {
      s: entry.size,
      m: entry.mtimeMs,
      c: entry.ctimeMs,
      p: entry.provider,
      r: entry.records.map((record) => [
        record.timestampMs,
        intern(models, modelIndex, record.model),
        intern(sessions, sessionIndex, record.sessionId),
        record.totals.uncachedInputTokens,
        record.totals.cachedInputTokens,
        record.totals.cacheCreationTokens,
        record.totals.outputTokens,
        record.totals.reasoningTokens,
        record.dedupeKey,
        record.reportedCostUsd,
        intern(paths, pathIndex, record.projectPath),
        record.sessionTitle ?? "",
        record.cacheCreation1hTokens ?? 0,
        record.forkCopy ? 1 : 0,
      ]),
    };
  }

  return { version: USAGE_SCAN_CACHE_VERSION, models, sessions, paths, files };
}

export function decodeScanCache(document: unknown): ScanCache {
  const cache: ScanCache = new Map();
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  if (root.version !== USAGE_SCAN_CACHE_VERSION) return cache;
  if (!Array.isArray(root.models) || !Array.isArray(root.sessions)) return cache;
  if (!Array.isArray(root.paths)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;
  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  if (!root.paths.every((value) => typeof value === "string")) return cache;

  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];
  const paths = root.paths as readonly string[];

  for (const [path, raw] of Object.entries(root.files)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedFile>;
    if (
      !isNonNegativeFiniteNumber(entry.s) ||
      !isNonNegativeFiniteNumber(entry.m) ||
      !isNonNegativeFiniteNumber(entry.c)
    ) {
      continue;
    }
    if (
      entry.p !== "claude" &&
      entry.p !== "codex" &&
      entry.p !== "pi" &&
      entry.p !== "cursor" &&
      entry.p !== "opencode"
    ) {
      continue;
    }
    if (!Array.isArray(entry.r)) continue;

    const provider = entry.p;
    const records: UsageRecord[] = [];
    let corrupt = false;
    for (const row of entry.r) {
      if (!Array.isArray(row) || row.length !== 14) {
        corrupt = true;
        break;
      }
      const [
        timestampMs,
        modelIdx,
        sessionIdx,
        uncached,
        cached,
        cacheCreation,
        output,
        reasoning,
        dedupeKey,
        reportedCostUsd,
        projectIdx,
        sessionTitle,
        cacheCreation1h,
        forkCopy,
      ] = row as unknown as SerializedRecord;
      const model = typeof modelIdx === "number" ? models[modelIdx] : undefined;
      if (
        !isNonNegativeFiniteNumber(timestampMs) ||
        model === undefined ||
        !Number.isInteger(modelIdx) ||
        !Number.isInteger(sessionIdx) ||
        !Number.isInteger(projectIdx) ||
        typeof sessionTitle !== "string" ||
        !isNonNegativeFiniteNumber(uncached) ||
        !isNonNegativeFiniteNumber(cached) ||
        !isNonNegativeFiniteNumber(cacheCreation) ||
        !isNonNegativeFiniteNumber(cacheCreation1h) ||
        cacheCreation1h > cacheCreation ||
        (forkCopy !== 0 && forkCopy !== 1) ||
        !isNonNegativeFiniteNumber(output) ||
        !isNonNegativeFiniteNumber(reasoning) ||
        reasoning > output ||
        (dedupeKey !== null && typeof dedupeKey !== "string") ||
        (reportedCostUsd !== null && !Number.isFinite(reportedCostUsd))
      ) {
        corrupt = true;
        break;
      }
      records.push({
        provider,
        timestampMs,
        model,
        sessionId:
          (typeof sessionIdx === "number" ? sessions[sessionIdx] : undefined) ??
          "",
        projectPath:
          (typeof projectIdx === "number" ? paths[projectIdx] : undefined) ?? "",
        sessionTitle,
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd:
          typeof reportedCostUsd === "number" ? reportedCostUsd : null,
        dedupeKey: typeof dedupeKey === "string" ? dedupeKey : null,
        ...(cacheCreation1h > 0 ? { cacheCreation1hTokens: cacheCreation1h } : {}),
        ...(forkCopy === 1 ? { forkCopy: true } : {}),
      });
    }
    if (corrupt) continue;
    cache.set(path, {
      size: entry.s,
      mtimeMs: entry.m,
      ctimeMs: entry.c,
      provider,
      records,
    });
  }

  return cache;
}

function pathUnderRoot(path: string, root: string): boolean {
  return isPathWithin(path, root);
}

export function pruneScanCache(
  cache: ScanCache,
  options: {
    livePaths: ReadonlySet<string>;
    walkedRoots: readonly string[];
    retentionCutoffMs: number;
  },
): number {
  let removed = 0;
  for (const [path, entry] of cache) {
    // The walk includes restored files by ctime, and cached records can keep
    // older files in the window. Do not evict files this scan still uses.
    const agedOut =
      !options.livePaths.has(path) &&
      Math.max(entry.mtimeMs, entry.ctimeMs) < options.retentionCutoffMs;
    const underWalkedRoot = options.walkedRoots.some((root) =>
      pathUnderRoot(path, root),
    );
    const deleted = underWalkedRoot && !options.livePaths.has(path);
    if (agedOut || deleted) {
      cache.delete(path);
      removed += 1;
    }
  }
  return removed;
}

export function fingerprintFiles(
  files: readonly {
    path: string;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
  }[],
): string {
  const parts = files
    .map(
      (file) => `${file.path}\0${file.size}\0${file.mtimeMs}\0${file.ctimeMs}`,
    )
    .sort();
  // FNV-1a 64-bit-ish string hash — fast, good enough for invalidation.
  let hash = 2166136261;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 10;
    hash = Math.imul(hash, 16777619);
  }
  return `${parts.length.toString(16)}:${(hash >>> 0).toString(16)}`;
}

export interface PersistedBaseScan {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  fingerprint: string;
  ratesKey: string;
  computedAtMs: number;
  buckets: UsageBucket[];
  sources: UsageSource[];
  pricing: UsageSummary["pricing"];
  sessionsByDay: Map<string, Set<string>>;
  cursorEnabled: boolean;
  cursorDatabasePath: string;
  cursorFetchedAtMs: number | null;
  sourcesKey: string;
  fileCount: number;
  fileHits: number;
  fileMisses: number;
  filesParsed: number;
}

interface SerializedBaseCache {
  version: number;
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  fingerprint: string;
  ratesKey: string;
  computedAtMs: number;
  buckets: UsageBucket[];
  sources: UsageSource[];
  pricing: UsageSummary["pricing"];
  sessionsByDay: Record<string, string[]>;
  cursorEnabled: boolean;
  cursorDatabasePath: string;
  cursorFetchedAtMs: number | null;
  sourcesKey: string;
  fileCount: number;
  fileHits: number;
  fileMisses: number;
  filesParsed: number;
}

export function encodeBaseCache(base: PersistedBaseScan): SerializedBaseCache {
  const sessionsByDay: Record<string, string[]> = {};
  for (const [day, ids] of base.sessionsByDay) {
    sessionsByDay[day] = [...ids];
  }
  return {
    version: USAGE_BASE_CACHE_VERSION,
    sinceDay: base.sinceDay,
    untilDay: base.untilDay,
    timeZone: base.timeZone,
    fingerprint: base.fingerprint,
    ratesKey: base.ratesKey,
    computedAtMs: base.computedAtMs,
    buckets: base.buckets,
    sources: base.sources,
    pricing: base.pricing,
    sessionsByDay,
    cursorEnabled: base.cursorEnabled,
    cursorDatabasePath: base.cursorDatabasePath,
    cursorFetchedAtMs: base.cursorFetchedAtMs,
    sourcesKey: base.sourcesKey,
    fileCount: base.fileCount,
    fileHits: base.fileHits,
    fileMisses: base.fileMisses,
    filesParsed: base.filesParsed,
  };
}

export function decodeBaseCache(document: unknown): PersistedBaseScan | null {
  if (typeof document !== "object" || document === null) return null;
  const root = document as Partial<SerializedBaseCache>;
  if (root.version !== USAGE_BASE_CACHE_VERSION) return null;
  if (
    typeof root.sinceDay !== "string" ||
    typeof root.untilDay !== "string" ||
    typeof root.timeZone !== "string" ||
    typeof root.fingerprint !== "string" ||
    typeof root.ratesKey !== "string" ||
    !isNonNegativeFiniteNumber(root.computedAtMs) ||
    !Array.isArray(root.buckets) ||
    !Array.isArray(root.sources) ||
    typeof root.pricing !== "object" ||
    root.pricing === null ||
    typeof root.sessionsByDay !== "object" ||
    root.sessionsByDay === null ||
    typeof root.cursorEnabled !== "boolean" ||
    typeof root.cursorDatabasePath !== "string" ||
    typeof root.sourcesKey !== "string" ||
    (root.cursorFetchedAtMs !== null &&
      !isNonNegativeFiniteNumber(root.cursorFetchedAtMs)) ||
    !isNonNegativeInteger(root.fileCount) ||
    !isValidDay(root.sinceDay) ||
    !isValidDay(root.untilDay) ||
    root.sinceDay > root.untilDay ||
    !isPricing(root.pricing) ||
    !root.buckets.every(isUsageBucket) ||
    !root.sources.every(isUsageSource)
  ) {
    return null;
  }

  const sessionsByDay = new Map<string, Set<string>>();
  for (const [day, ids] of Object.entries(root.sessionsByDay)) {
    if (!isValidDay(day) || !Array.isArray(ids) || !ids.every(isString)) {
      return null;
    }
    sessionsByDay.set(
      day,
      new Set(ids.filter((id): id is string => typeof id === "string")),
    );
  }

  return {
    sinceDay: root.sinceDay,
    untilDay: root.untilDay,
    timeZone: root.timeZone,
    fingerprint: root.fingerprint,
    ratesKey: root.ratesKey,
    computedAtMs: root.computedAtMs,
    buckets: root.buckets,
    sources: root.sources,
    pricing: root.pricing,
    sessionsByDay,
    cursorEnabled: root.cursorEnabled,
    cursorDatabasePath: root.cursorDatabasePath,
    cursorFetchedAtMs: root.cursorFetchedAtMs,
    sourcesKey: root.sourcesKey,
    fileCount: root.fileCount,
    fileHits: isNonNegativeInteger(root.fileHits) ? root.fileHits : 0,
    fileMisses: isNonNegativeInteger(root.fileMisses) ? root.fileMisses : 0,
    filesParsed: isNonNegativeInteger(root.filesParsed) ? root.filesParsed : 0,
  };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return isNonNegativeFiniteNumber(value) && Number.isInteger(value);
}

function isProvider(value: unknown): value is UsageProviderKind {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "pi" ||
    value === "cursor" ||
    value === "opencode" ||
    value === "devin"
  );
}

function isTokenTotals(value: unknown): value is UsageTokenTotals {
  if (typeof value !== "object" || value === null) return false;
  const totals = value as Partial<UsageTokenTotals>;
  return (
    isNonNegativeFiniteNumber(totals.uncachedInputTokens) &&
    isNonNegativeFiniteNumber(totals.cachedInputTokens) &&
    isNonNegativeFiniteNumber(totals.cacheCreationTokens) &&
    isNonNegativeFiniteNumber(totals.outputTokens) &&
    isNonNegativeFiniteNumber(totals.reasoningTokens) &&
    totals.reasoningTokens <= totals.outputTokens
  );
}

function isUsageBucket(value: unknown): value is UsageBucket {
  if (typeof value !== "object" || value === null) return false;
  const bucket = value as Partial<UsageBucket>;
  return (
    typeof bucket.day === "string" &&
    isValidDay(bucket.day) &&
    isProvider(bucket.provider) &&
    typeof bucket.model === "string" &&
    typeof bucket.projectPath === "string" &&
    typeof bucket.sessionId === "string" &&
    typeof bucket.sessionTitle === "string" &&
    isTokenTotals(bucket.totals) &&
    isNonNegativeFiniteNumber(bucket.costUsd) &&
    isNonNegativeFiniteNumber(bucket.cacheSavingsUsd) &&
    (bucket.costSource === "providerReported" ||
      bucket.costSource === "modelPriced" ||
      bucket.costSource === "unpriced") &&
    isNonNegativeInteger(bucket.records) &&
    isNonNegativeInteger(bucket.unpricedRecords) &&
    bucket.unpricedRecords <= bucket.records &&
    isNonNegativeInteger(bucket.sessions)
  );
}

function isUsageSource(value: unknown): value is UsageSource {
  if (typeof value !== "object" || value === null) return false;
  const source = value as Partial<UsageSource>;
  return (
    isProvider(source.provider) &&
    typeof source.path === "string" &&
    (source.status === "ok" ||
      source.status === "missing" ||
      source.status === "partial" ||
      source.status === "failed") &&
    isNonNegativeInteger(source.scannedFiles) &&
    isNonNegativeInteger(source.skippedFiles) &&
    isNonNegativeInteger(source.distinctSessions) &&
    (source.message === null || typeof source.message === "string")
  );
}

function isPricing(value: unknown): value is UsageSummary["pricing"] {
  if (typeof value !== "object" || value === null) return false;
  const pricing = value as Partial<UsageSummary["pricing"]>;
  return (
    (pricing.status === "fresh" ||
      pricing.status === "cached" ||
      pricing.status === "unavailable") &&
    typeof pricing.source === "string" &&
    (pricing.fetchedAt === null || typeof pricing.fetchedAt === "string") &&
    isNonNegativeInteger(pricing.knownModels)
  );
}
