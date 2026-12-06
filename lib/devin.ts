import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { normalizeProjectPath } from "./projects";
import { readSqliteDatabase, statSqliteDatabase, tableNames, type SqliteDatabase } from "./sqlite";
import { totalTokens, type UsageRecord, type UsageTokenTotals } from "./types";

export type DevinDatabase = SqliteDatabase;

/** Devin CLI data directories (`sessions.db` lives directly inside). */
export function devinDataDirs(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const dirs: string[] = [];
  const appData = environment.APPDATA?.trim();
  if (platform === "win32" && appData) {
    dirs.push(NodePath.join(appData, "devin", "cli"));
  }
  dirs.push(NodePath.join(NodeOS.homedir(), ".local", "share", "devin", "cli"));
  return [...new Set(dirs)];
}

export async function resolveDevinDatabases(
  dataDirs: readonly string[] = devinDataDirs(),
): Promise<DevinDatabase[]> {
  const found: DevinDatabase[] = [];
  for (const dir of dataDirs) {
    const database = await statSqliteDatabase(NodePath.join(dir, "sessions.db"));
    if (database) found.push(database);
  }
  return found;
}

const EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh|max)$/u;

/**
 * Devin names models `<base>[-<effort>][-priority]` with dashed versions
 * (`gpt-5-5-high-priority`, `claude-5-fable-medium`). Map them onto the
 * LiteLLM names the other providers already price against, keeping
 * `-priority` so those requests get LiteLLM's priority-tier rates.
 */
export function devinModelName(raw: string): string {
  const name = raw.trim().toLowerCase();
  const priority = name.endsWith("-priority");
  const base = name
    .replace(/-priority$/u, "")
    .replace(EFFORT_SUFFIX_RE, "")
    .replace(/^gpt-(\d+)-(\d+)(?=$|-)/u, "gpt-$1.$2")
    .replace(/^claude-(\d+)-([a-z]+)(?=$|-)/u, "claude-$2-$1");
  return priority ? `${base}-priority` : base;
}

interface DevinRow {
  row_id: unknown;
  session_id: unknown;
  created_at: unknown;
  request_id: unknown;
  message_id: unknown;
  completed_at: unknown;
  model: unknown;
  input: unknown;
  output: unknown;
  cache_read: unknown;
  cache_write: unknown;
}

/** A session's current title and folder; renames apply to earlier rows too. */
export interface DevinSession {
  title: string;
  projectPath: string;
}

const metric = (name: string) =>
  `json_extract(m.chat_message, '$.metadata.metrics.${name}')`;

// Compaction re-saves earlier assistant turns as new nodes with the same
// request id, so the oldest row (lowest row_id) is the one that was billed.
const QUERY = `
  SELECT m.row_id AS row_id, m.session_id AS session_id, m.created_at AS created_at,
    json_extract(m.chat_message, '$.metadata.request_id') AS request_id,
    json_extract(m.chat_message, '$.message_id') AS message_id,
    json_extract(m.chat_message, '$.metadata.created_at') AS completed_at,
    json_extract(m.chat_message, '$.metadata.generation_model') AS model,
    ${metric("input_tokens")} AS input,
    ${metric("output_tokens")} AS output,
    ${metric("cache_read_tokens")} AS cache_read,
    ${metric("cache_creation_tokens")} AS cache_write
  FROM message_nodes m
  WHERE m.row_id > ? AND m.created_at >= ?
    AND json_extract(m.chat_message, '$.role') = 'assistant'
  ORDER BY m.row_id`;

function int(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function devinRowToRecord(
  row: DevinRow,
  session: DevinSession | undefined,
): UsageRecord | null {
  const model = text(row.model);
  const sessionId = text(row.session_id);
  if (!model || !sessionId) return null;

  const completedMs = Date.parse(text(row.completed_at));
  const timestampMs = Number.isFinite(completedMs)
    ? completedMs
    : int(row.created_at) * 1000;
  if (timestampMs <= 0) return null;

  // Devin reports uncached input separately from cache reads and writes.
  const totals: UsageTokenTotals = {
    uncachedInputTokens: int(row.input),
    cachedInputTokens: int(row.cache_read),
    cacheCreationTokens: int(row.cache_write),
    outputTokens: int(row.output),
    reasoningTokens: 0,
  };
  if (totalTokens(totals) === 0) return null;

  return {
    provider: "devin",
    timestampMs,
    model: devinModelName(model),
    sessionId,
    sessionTitle: session?.title ?? "",
    projectPath: session?.projectPath ?? "",
    totals,
    reportedCostUsd: null,
    dedupeKey: text(row.request_id) || text(row.message_id) || `row:${String(row.row_id)}`,
  };
}

/**
 * What a previous read saw, so the next read only fetches newer rows.
 * `message_nodes.row_id` is AUTOINCREMENT: rows are never renumbered, so new
 * usage always lands above `lastRowId` and an indexed range read finds it.
 */
export interface DevinSnapshot {
  /** Window start of the last full read; records older than it are absent. */
  sinceMs: number;
  /** Highest row id in the table at read time. */
  lastRowId: number;
  /** Rows at or below `lastRowId`; a change means rows were deleted. */
  rowsThrough: number;
  /** Billed request ids, oldest row first, so compaction copies stay out. */
  seen: ReadonlySet<string>;
  records: readonly UsageRecord[];
}

/**
 * Read every row again once the window has moved this far past the last full
 * read, so records that aged out of every window do not pile up.
 */
const DEVIN_FULL_READ_DRIFT_MS = 7 * 86_400_000;
const DEVIN_SNAPSHOT_VERSION = 1;

export type DevinReadResult =
  | { ok: true; records: readonly UsageRecord[]; snapshot: DevinSnapshot }
  | { ok: false; message: string };

/**
 * Read assistant-message usage newer than `sinceMs`, without writing. With a
 * `previous` snapshot covering `sinceMs`, only rows added since are read; a
 * deletion (or a narrower previous window) falls back to a full read.
 */
export async function readDevinRecords(
  databasePath: string,
  sinceMs: number,
  previous?: DevinSnapshot,
): Promise<DevinReadResult> {
  const result = await readSqliteDatabase(databasePath, "Devin", (database): DevinSnapshot => {
    const tables = tableNames(database);
    if (!tables.has("message_nodes") || !tables.has("sessions")) {
      return { sinceMs, lastRowId: 0, rowsThrough: 0, seen: new Set(), records: [] };
    }
    const { lastRowId, rows: totalRows } = database
      .prepare("SELECT COALESCE(MAX(row_id), 0) AS lastRowId, COUNT(*) AS rows FROM message_nodes")
      .get() as { lastRowId: number; rows: number };
    // Plain COUNT(*) reads a small index; a row_id range count walks the table.
    const countThrough = (rowId: number) =>
      totalRows -
      (database
        .prepare("SELECT COUNT(*) AS n FROM message_nodes WHERE row_id > ?")
        .get(rowId) as { n: number }).n;

    let base: DevinSnapshot | null =
      previous &&
      previous.sinceMs <= sinceMs &&
      sinceMs - previous.sinceMs < DEVIN_FULL_READ_DRIFT_MS &&
      previous.lastRowId <= lastRowId
        ? previous
        : null;
    if (base && countThrough(base.lastRowId) !== base.rowsThrough) base = null;

    const sessions = readSessions(database);
    const seen = new Set(base?.seen);
    // Sessions are renamed after their first rows, so earlier rows take the
    // current title and folder too.
    const records = (base?.records ?? []).map((record) => withSession(record, sessions));
    if (!base || base.lastRowId < lastRowId) {
      const rows = database
        .prepare(QUERY)
        .all(base?.lastRowId ?? 0, Math.floor((base?.sinceMs ?? sinceMs) / 1000)) as unknown as DevinRow[];
      for (const row of rows) {
        const record = devinRowToRecord(row, sessions.get(text(row.session_id)));
        if (!record || seen.has(record.dedupeKey!)) continue;
        seen.add(record.dedupeKey!);
        records.push(record);
      }
    }
    return { sinceMs: base?.sinceMs ?? sinceMs, lastRowId, rowsThrough: totalRows, seen, records };
  });
  return result.ok
    ? { ok: true, records: result.value.records, snapshot: result.value }
    : result;
}

function readSessions(database: DatabaseSync): Map<string, DevinSession> {
  const rows = database
    .prepare("SELECT id, title, working_directory FROM sessions")
    .all() as { id: unknown; title: unknown; working_directory: unknown }[];
  return new Map(
    rows.map((row) => [
      text(row.id),
      {
        title: text(row.title),
        projectPath:
          typeof row.working_directory === "string"
            ? normalizeProjectPath(row.working_directory)
            : "",
      },
    ]),
  );
}

function withSession(
  record: UsageRecord,
  sessions: ReadonlyMap<string, DevinSession>,
): UsageRecord {
  const session = sessions.get(record.sessionId);
  return !session ||
    (session.title === record.sessionTitle && session.projectPath === record.projectPath)
    ? record
    : { ...record, sessionTitle: session.title, projectPath: session.projectPath };
}

type EncodedDevinRecord = [
  timestampMs: number,
  model: string,
  sessionId: string,
  sessionTitle: string,
  projectPath: string,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  dedupeKey: string,
];

/** A snapshot as JSON, so a bb restart only reads rows added since. */
export function encodeDevinSnapshot(snapshot: DevinSnapshot): unknown {
  return {
    version: DEVIN_SNAPSHOT_VERSION,
    sinceMs: snapshot.sinceMs,
    lastRowId: snapshot.lastRowId,
    rowsThrough: snapshot.rowsThrough,
    seen: [...snapshot.seen],
    records: snapshot.records.map((record): EncodedDevinRecord => [
      record.timestampMs,
      record.model,
      record.sessionId,
      record.sessionTitle ?? "",
      record.projectPath,
      record.totals.uncachedInputTokens,
      record.totals.cachedInputTokens,
      record.totals.cacheCreationTokens,
      record.totals.outputTokens,
      record.dedupeKey ?? "",
    ]),
  };
}

export function decodeDevinSnapshot(value: unknown): DevinSnapshot | null {
  const root = value as Partial<{
    version: unknown;
    sinceMs: unknown;
    lastRowId: unknown;
    rowsThrough: unknown;
    seen: unknown;
    records: unknown;
  }> | null;
  if (
    root?.version !== DEVIN_SNAPSHOT_VERSION ||
    !isCount(root.sinceMs) ||
    !isCount(root.lastRowId) ||
    !isCount(root.rowsThrough) ||
    !Array.isArray(root.seen) ||
    !root.seen.every((key) => typeof key === "string") ||
    !Array.isArray(root.records)
  ) {
    return null;
  }
  const records: UsageRecord[] = [];
  for (const row of root.records) {
    if (!Array.isArray(row) || row.length !== 10) return null;
    const [timestampMs, model, sessionId, sessionTitle, projectPath, uncached, cached, cacheWrite, output, dedupeKey] =
      row as EncodedDevinRecord;
    if (
      !isCount(timestampMs) ||
      typeof model !== "string" ||
      typeof sessionId !== "string" ||
      typeof sessionTitle !== "string" ||
      typeof projectPath !== "string" ||
      ![uncached, cached, cacheWrite, output].every(isCount) ||
      typeof dedupeKey !== "string"
    ) {
      return null;
    }
    records.push({
      provider: "devin",
      timestampMs,
      model,
      sessionId,
      sessionTitle,
      projectPath,
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheCreationTokens: cacheWrite,
        outputTokens: output,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      dedupeKey,
    });
  }
  return {
    sinceMs: root.sinceMs,
    lastRowId: root.lastRowId,
    rowsThrough: root.rowsThrough,
    seen: new Set(root.seen as string[]),
    records,
  };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
