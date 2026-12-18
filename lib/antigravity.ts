import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { normalizeHostPath, pathSegments } from "./host-path";
import { normalizeProjectPath } from "./projects";
import {
  decodePackedVarints,
  decodeProtobuf,
  decodeString,
  decodeTimestampMs,
  safeNonNegativeInt,
} from "./protobuf";
import { readSqliteDatabase, statSqliteDatabase, tableNames, type SqliteDatabase } from "./sqlite";
import { totalTokens, type UsageRecord, type UsageTokenTotals } from "./types";

/** Protobuf wire field numbers observed in Antigravity conversation SQLite blobs. */
const TRAJECTORY_META = {
  workspaceInfo: 1,
  createdAt: 2,
  cascadeId: 6,
  workspaceUri: 7,
} as const;

const WORKSPACE_INFO = {
  uri: 1,
} as const;

const STEP_META = {
  createdAt: 1,
  completedAt: 7,
  finishedAt: 8,
} as const;

const GEN_META = {
  chatModel: 1,
  stepIndices: 2,
} as const;

const CHAT_MODEL_META = {
  aggregateUsage: 4,
  attempts: 17,
  modelName: 19,
  attributes: 20,
} as const;

const ATTEMPT_META = {
  usage: 2,
} as const;

const MAP_ENTRY = {
  key: 1,
  value: 2,
} as const;

const USAGE_STATS = {
  uncachedInput: 2,
  output: 3,
  cacheRead: 5,
  responseId: 7,
  reasoning: 9,
  apiResponseId: 11,
} as const;

const EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh|extra|max)$/u;
const THINKING_SUFFIX_RE = /(?<!-extended)-thinking$/u;
const WINDOWS_DRIVE_URI_PATH_RE = /^\/([A-Za-z]):(\/.*)?$/u;

/** Antigravity App and CLI data directories (`conversations/` lives directly inside). */
export function antigravityDataDirs(homeDir: string = NodeOS.homedir()): string[] {
  return [
    NodePath.join(homeDir, ".gemini", "antigravity"),
    NodePath.join(homeDir, ".gemini", "antigravity-cli"),
  ];
}

export interface AntigravityConversationFile {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  /** Raw `.db` and optional `.db-wal` stats for base-cache fingerprinting. */
  stat: SqliteDatabase["stat"];
}

export interface AntigravitySources {
  /** Existing `<dataDir>/conversations` folders. */
  conversationDirs: string[];
  /** Existing `conversation_summaries.db` databases (plus WAL stats). */
  summaryDatabases: SqliteDatabase[];
}

export interface AntigravitySummary {
  title: string;
  projectPath: string;
}

/**
 * Antigravity appends effort and thinking suffixes to model names
 * (`gemini-4-neon-high`, `claude-opus-4-6-thinking`). Strip them so usage
 * maps onto LiteLLM's base model rates while keeping `-extended-thinking`.
 */
export function antigravityModelName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(EFFORT_SUFFIX_RE, "")
    .replace(THINKING_SUFFIX_RE, "");
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveAntigravitySources(
  dirs: readonly string[] = antigravityDataDirs(),
): Promise<AntigravitySources> {
  const conversationDirs: string[] = [];
  const summaryDatabases: SqliteDatabase[] = [];

  for (const dir of dirs) {
    const conversations = NodePath.join(dir, "conversations");
    const [hasConversations, summary] = await Promise.all([
      isDirectory(conversations),
      statSqliteDatabase(NodePath.join(dir, "conversation_summaries.db")),
    ]);
    if (hasConversations) conversationDirs.push(conversations);
    if (summary) summaryDatabases.push(summary);
  }

  return { conversationDirs, summaryDatabases };
}

/** Combine a SQLite `.db` and optional `.db-wal` into one cacheable file entry. */
export async function statAntigravityConversation(
  databasePath: string,
): Promise<AntigravityConversationFile | null> {
  const database = await statSqliteDatabase(databasePath);
  if (!database) return null;
  const main = database.stat[0];
  const wal = database.stat[1];
  return {
    path: database.path,
    // Adding `wal.size + 1` distinguishes "no WAL" from a 0-byte WAL.
    size: main.size + (wal ? wal.size + 1 : 0),
    mtimeMs: Math.max(main.mtimeMs, wal?.mtimeMs ?? 0),
    ctimeMs: Math.max(main.ctimeMs, wal?.ctimeMs ?? 0),
    stat: database.stat,
  };
}

/** List `<dir>/*.db` conversations modified or created since `sinceMs`. */
export async function listAntigravityConversations(
  conversationDir: string,
  sinceMs: number,
): Promise<AntigravityConversationFile[]> {
  let entries;
  try {
    entries = await NodeFSP.readdir(conversationDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = entries
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".db"))
    .map((entry) => NodePath.join(conversationDir, entry.name));

  const stated = await Promise.all(candidates.map(statAntigravityConversation));
  return stated.filter(
    (file): file is AntigravityConversationFile =>
      file !== null && (file.mtimeMs >= sinceMs || file.ctimeMs >= sinceMs),
  );
}

/**
 * Read conversation titles and fallback workspace paths from each
 * `conversation_summaries.db`. `complete` is false when any database could not
 * be read, so callers avoid caching partial metadata.
 */
export async function readAntigravitySummaries(
  databases: readonly SqliteDatabase[],
): Promise<{ summaries: Map<string, AntigravitySummary>; complete: boolean }> {
  const summaries = new Map<string, AntigravitySummary>();
  let complete = true;

  for (const dbInfo of databases) {
    const result = await readSqliteDatabase(dbInfo.path, "Antigravity summaries", (database) => {
      if (!tableNames(database).has("conversation_summaries")) return [];
      return database
        .prepare(
          "SELECT conversation_id, title, preview, workspace_uris FROM conversation_summaries",
        )
        .all() as {
        conversation_id: unknown;
        title: unknown;
        preview: unknown;
        workspace_uris: unknown;
      }[];
    });
    if (!result.ok) {
      complete = false;
      continue;
    }
    for (const row of result.value) {
      const id = text(row.conversation_id);
      if (!id) continue;
      const title = text(row.title) || text(row.preview);
      const projectPath = parseWorkspaceUrisJson(row.workspace_uris);
      const existing = summaries.get(id);
      summaries.set(id, {
        title: title || existing?.title || "",
        projectPath: projectPath || existing?.projectPath || "",
      });
    }
  }
  return { summaries, complete };
}

export type AntigravityReadResult =
  | { ok: true; records: UsageRecord[] }
  | { ok: false; message: string };

/**
 * Read every billable model generation from one Antigravity conversation
 * SQLite database (`~/.gemini/antigravity[-cli]/conversations/<id>.db`),
 * without writing to it.
 */
export async function readAntigravityConversation(
  databasePath: string,
): Promise<AntigravityReadResult> {
  const sessionFallback = NodePath.basename(databasePath, ".db");
  const result = await readSqliteDatabase(databasePath, "Antigravity", (database) => {
    const tables = tableNames(database);
    if (!tables.has("gen_metadata")) return [] as UsageRecord[];

    const trajectory = tables.has("trajectory_metadata_blob")
      ? readTrajectoryMeta(database)
      : { cascadeId: "", projectPath: "", createdAtMs: 0 };
    const sessionId = trajectory.cascadeId || sessionFallback;

    const stepTimestamps = tables.has("steps")
      ? readStepTimestamps(database)
      : new Map<number, number>();

    const rows = database
      .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx")
      .all() as { idx: unknown; data: unknown }[];

    const records: UsageRecord[] = [];
    for (const row of rows) {
      const blob = toBytes(row.data);
      if (!blob) continue;
      const genIdx = typeof row.idx === "number" ? row.idx : records.length;
      records.push(
        ...parseGeneratorMetadata(blob, {
          genIdx,
          sessionId,
          projectPath: trajectory.projectPath,
          trajectoryCreatedAtMs: trajectory.createdAtMs,
          stepTimestamps,
        }),
      );
    }
    return records;
  });

  return result.ok ? { ok: true, records: result.value } : result;
}

function readTrajectoryMeta(
  database: import("node:sqlite").DatabaseSync,
): { cascadeId: string; projectPath: string; createdAtMs: number } {
  const row = database
    .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
    .get() as { data: unknown } | undefined;
  const blob = toBytes(row?.data);
  if (!blob) return { cascadeId: "", projectPath: "", createdAtMs: 0 };

  let cascadeId = "";
  let createdAtMs = 0;
  const workspaceUris: string[] = [];

  for (const field of decodeProtobuf(blob)) {
    if (field.wireType !== 2 || !field.bytes) continue;
    if (field.fieldNumber === TRAJECTORY_META.workspaceInfo) {
      for (const ws of decodeProtobuf(field.bytes)) {
        if (ws.fieldNumber === WORKSPACE_INFO.uri && ws.wireType === 2) {
          const uri = decodeString(ws.bytes);
          if (uri) workspaceUris.push(uri);
        }
      }
    } else if (field.fieldNumber === TRAJECTORY_META.createdAt && createdAtMs === 0) {
      createdAtMs = decodeTimestampMs(field.bytes);
    } else if (field.fieldNumber === TRAJECTORY_META.cascadeId && !cascadeId) {
      cascadeId = decodeString(field.bytes);
    } else if (field.fieldNumber === TRAJECTORY_META.workspaceUri) {
      const uri = decodeString(field.bytes);
      if (uri) workspaceUris.push(uri);
    }
  }

  return {
    cascadeId,
    projectPath: selectAntigravityProjectPath(workspaceUris),
    createdAtMs,
  };
}

function readStepTimestamps(
  database: import("node:sqlite").DatabaseSync,
): Map<number, number> {
  const timestamps = new Map<number, number>();
  const rows = database
    .prepare("SELECT idx, metadata FROM steps")
    .all() as { idx: unknown; metadata: unknown }[];

  for (const row of rows) {
    if (typeof row.idx !== "number") continue;
    const blob = toBytes(row.metadata);
    if (!blob) continue;

    let created = 0;
    let completed = 0;
    let finished = 0;
    for (const field of decodeProtobuf(blob)) {
      if (field.wireType !== 2 || !field.bytes) continue;
      if (field.fieldNumber === STEP_META.completedAt) completed = decodeTimestampMs(field.bytes);
      else if (field.fieldNumber === STEP_META.finishedAt) finished = decodeTimestampMs(field.bytes);
      else if (field.fieldNumber === STEP_META.createdAt) created = decodeTimestampMs(field.bytes);
    }
    const ts = completed || finished || created;
    if (ts > 0) timestamps.set(row.idx, ts);
  }
  return timestamps;
}

interface ParsedUsageStats {
  totals: UsageTokenTotals;
  responseId: string;
}

function parseUsageStats(bytes: Uint8Array): ParsedUsageStats | null {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let reasoning = 0;
  let responseId = "";
  let apiResponseId = "";

  for (const field of decodeProtobuf(bytes)) {
    if (field.wireType === 0) {
      const count = safeNonNegativeInt(field.varint) ?? 0;
      if (field.fieldNumber === USAGE_STATS.uncachedInput) input = count;
      else if (field.fieldNumber === USAGE_STATS.output) output = count;
      else if (field.fieldNumber === USAGE_STATS.cacheRead) cacheRead = count;
      else if (field.fieldNumber === USAGE_STATS.reasoning) reasoning = count;
    } else if (field.wireType === 2) {
      if (field.fieldNumber === USAGE_STATS.responseId) responseId = decodeString(field.bytes);
      else if (field.fieldNumber === USAGE_STATS.apiResponseId) {
        apiResponseId = decodeString(field.bytes);
      }
    }
  }

  const totals: UsageTokenTotals = {
    uncachedInputTokens: input,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: 0,
    outputTokens: output,
    reasoningTokens: Math.min(output, reasoning),
  };
  if (totalTokens(totals) === 0) return null;

  return { totals, responseId: apiResponseId || responseId };
}

function parseGeneratorMetadata(
  blob: Uint8Array,
  context: {
    genIdx: number;
    sessionId: string;
    projectPath: string;
    trajectoryCreatedAtMs: number;
    stepTimestamps: ReadonlyMap<number, number>;
  },
): UsageRecord[] {
  let chatModelBlob: Uint8Array | undefined;
  const stepIndices: number[] = [];

  for (const field of decodeProtobuf(blob)) {
    if (field.fieldNumber === GEN_META.chatModel && field.wireType === 2) {
      chatModelBlob = field.bytes;
    } else if (field.fieldNumber === GEN_META.stepIndices) {
      if (field.wireType === 2 && field.bytes) {
        stepIndices.push(...decodePackedVarints(field.bytes));
      } else if (field.wireType === 0) {
        const index = safeNonNegativeInt(field.varint);
        if (index !== null) stepIndices.push(index);
      }
    }
  }
  if (!chatModelBlob) return [];

  let rawModel = "";
  let aggregateUsage: ParsedUsageStats | null = null;
  const attemptUsages: ParsedUsageStats[] = [];
  let requestId = "";
  let lastStepIndex: number | null = null;

  for (const field of decodeProtobuf(chatModelBlob)) {
    if (field.wireType !== 2 || !field.bytes) continue;
    if (field.fieldNumber === CHAT_MODEL_META.modelName) {
      rawModel = decodeString(field.bytes);
    } else if (field.fieldNumber === CHAT_MODEL_META.aggregateUsage) {
      aggregateUsage = parseUsageStats(field.bytes);
    } else if (field.fieldNumber === CHAT_MODEL_META.attempts) {
      for (const attemptField of decodeProtobuf(field.bytes)) {
        if (
          attemptField.fieldNumber === ATTEMPT_META.usage &&
          attemptField.wireType === 2 &&
          attemptField.bytes
        ) {
          const parsed = parseUsageStats(attemptField.bytes);
          if (parsed) attemptUsages.push(parsed);
        }
      }
    } else if (field.fieldNumber === CHAT_MODEL_META.attributes) {
      let key = "";
      let value = "";
      for (const entry of decodeProtobuf(field.bytes)) {
        if (entry.wireType !== 2) continue;
        if (entry.fieldNumber === MAP_ENTRY.key) key = decodeString(entry.bytes);
        else if (entry.fieldNumber === MAP_ENTRY.value) value = decodeString(entry.bytes);
      }
      if (key === "request_id" && value) requestId = value;
      else if (key === "last_step_index" && /^\d+$/u.test(value)) {
        lastStepIndex = Number(value);
      }
    }
  }

  const model = antigravityModelName(rawModel);
  if (!model) return [];

  // Prefer per-attempt usage when present so long-context thresholds apply per
  // API call rather than to the sum of retried calls.
  const usages =
    attemptUsages.length > 0
      ? attemptUsages
      : aggregateUsage
        ? [aggregateUsage]
        : [];
  if (usages.length === 0) return [];

  const timestampMs = resolveGenerationTimestampMs(
    stepIndices,
    lastStepIndex,
    context.trajectoryCreatedAtMs,
    context.stepTimestamps,
  );
  if (timestampMs <= 0) return [];

  return usages.map((usage, attemptIndex): UsageRecord => {
    const dedupeKey = usage.responseId
      ? `resp:${usage.responseId}`
      : requestId
        ? `req:${requestId}:${attemptIndex}`
        : `${context.sessionId}:gen:${context.genIdx}:${attemptIndex}`;
    return {
      provider: "antigravity",
      timestampMs,
      model,
      sessionId: context.sessionId,
      projectPath: context.projectPath,
      totals: usage.totals,
      reportedCostUsd: null,
      dedupeKey,
    };
  });
}

function resolveGenerationTimestampMs(
  stepIndices: readonly number[],
  lastStepIndex: number | null,
  trajectoryCreatedAtMs: number,
  stepTimestamps: ReadonlyMap<number, number>,
): number {
  for (const stepIndex of stepIndices) {
    const ts = stepTimestamps.get(stepIndex);
    if (ts) return ts;
  }
  if (lastStepIndex !== null) {
    const ts =
      stepTimestamps.get(lastStepIndex + 1) ?? stepTimestamps.get(lastStepIndex);
    if (ts) return ts;
  }
  return trajectoryCreatedAtMs;
}

function parseWorkspaceUrisJson(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return "";
    return selectAntigravityProjectPath(
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return "";
  }
}

function isBbThreadStoragePath(path: string): boolean {
  const segments = pathSegments(path);
  for (let i = 1; i < segments.length; i += 1) {
    if (
      segments[i - 1].toLowerCase() === ".bb" &&
      segments[i].toLowerCase() === "thread-storage"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Convert a `file://` URI (POSIX, Windows drive including VS Code/Electron's
 * percent-encoded `file:///c%3A/...`, or Windows UNC `file://server/share/...`)
 * or a plain path into a normalized host path, regardless of the host OS.
 */
export function workspaceUriToPath(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed) return "";
  if (!/^file:\/\//iu.test(trimmed)) {
    return normalizeHostPath(trimmed) || normalizeProjectPath(trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return "";
  }
  const host = parsed.hostname;
  if (host && host.toLowerCase() !== "localhost") {
    return normalizeHostPath(`\\\\${host}${decodedPath.replaceAll("/", "\\")}`);
  }
  const drive = WINDOWS_DRIVE_URI_PATH_RE.exec(decodedPath);
  if (drive) {
    const rest = (drive[2] ?? "\\").replaceAll("/", "\\");
    return normalizeHostPath(`${drive[1].toUpperCase()}:${rest}`);
  }
  return normalizeHostPath(decodedPath);
}

/**
 * Pick the workspace path for an Antigravity conversation. When bb launches
 * Antigravity it adds `.bb/thread-storage/thr_*` alongside the real repo or
 * worktree, so prefer any non-thread-storage workspace.
 */
export function selectAntigravityProjectPath(uris: readonly string[]): string {
  let fallback = "";
  for (const uri of uris) {
    const resolved = workspaceUriToPath(uri);
    if (!resolved) continue;
    if (!isBbThreadStoragePath(resolved)) return resolved;
    if (!fallback) fallback = resolved;
  }
  return fallback;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
