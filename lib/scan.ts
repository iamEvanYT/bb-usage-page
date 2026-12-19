import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeZlib from "node:zlib";
import {
  listAntigravityConversations,
  readAntigravityConversation,
  readAntigravitySummaries,
  resolveAntigravitySources,
  statAntigravityConversation,
  type AntigravityConversationFile,
  type AntigravitySources,
  type AntigravitySummary,
} from "./antigravity";
import { defaultCursorDatabasePath, readCursorAuth } from "./cursor-auth";
import { fetchCursorUsage } from "./cursor-api";
import { DatabaseReads } from "./database-reads";
import { resolveDevinDatabases } from "./devin";
import {
  dayInTimeZone,
  localDayEndMs,
  localDayStartMs,
  makeWindow,
} from "./format";
import { displayHomePath, isPathWithin } from "./host-path";
import { resolveOpenCodeDatabases } from "./opencode";
import {
  extractCwdFromLine,
  inferProjectPathFromTranscriptPath,
} from "./projects";
import {
  cacheSavingsUsd,
  isIgnoredUsageModel,
  LITELLM_RATES_URL,
  parseRateTable,
  priceUsage,
  rateKey,
  type RateTable,
} from "./pricing";
import type { SqliteDatabase } from "./sqlite";
import {
  BASE_CACHE_FILE,
  DEVIN_CACHE_FILE,
  RATES_CACHE_FILE,
  SCAN_CACHE_FILE,
  usageDataPath,
} from "./plugin-data";
import {
  decodeBaseCache,
  decodeScanCache,
  encodeBaseCache,
  encodeScanCache,
  fingerprintFiles,
  pruneScanCache,
  type PersistedBaseScan,
  type ScanCache,
} from "./scan-cache";
import {
  initialCodexScanState,
  mightCarryUsage,
  parseClaudeLine,
  parseCodexLine,
  parsePiLine,
} from "./transcripts";
import {
  CURSOR_ACCOUNT_PROJECT_PATH,
  addTotals,
  EMPTY_TOTALS,
  PROVIDER_ORDER,
  type MachineScan,
  type UsageBucket,
  type UsageProviderKind,
  type UsageRecord,
  type UsageSource,
  type UsageSummary,
} from "./types";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const CACHE_RETENTION_DAYS = 90;
/**
 * Serve a warm base scan without walking the filesystem. Fresh agent turns can
 * lag up to this window until the next walk; manual refresh passes force.
 */
const BASE_HOT_TTL_MS = 15_000;
/** Always scan this far back so 7/30/90 switches are pure in-memory slices. */
const BASE_WINDOW_DAYS = 90;
const CURSOR_BASE_TTL_MS = 15 * 60 * 1000;
/** Coalesce cache writes from rescans this close together. */
const PERSIST_DELAY_MS = 30_000;

interface TranscriptFile {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface UsageScanDeps {
  dataDir: string;
  log?: (message: string) => void;
}

export interface ScanOptions {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  /**
   * Bust summary cache and drop the durable file-parse cache so transcripts
   * are re-read from disk.
   */
  force?: boolean;
  cursor?: CursorScanOptions;
  /**
   * Transcript and database providers to read; omitted means all of them.
   * Cursor stays governed by `cursor.enabled`.
   */
  providers?: readonly UsageProviderKind[];
  /** Claude Code config directories (`~` allowed); defaults to `~/.claude`. */
  claudeDirs?: readonly string[];
}

export interface CursorScanOptions {
  enabled: boolean;
  databasePath?: string;
}

function cursorDatabasePath(options: CursorScanOptions | undefined): string {
  return options?.databasePath?.trim() ?? "";
}

/** Stable identity of the local providers and directories a scan reads. */
function sourcesKey(input: ScanOptions): string {
  const enabled = new Set(input.providers ?? PROVIDER_ORDER);
  const providers = PROVIDER_ORDER.filter(
    (provider) => provider !== "cursor" && enabled.has(provider),
  ).join(",");
  const claude = enabled.has("claude")
    ? claudeConfigDirs(input.claudeDirs).join("\0")
    : "";
  return `${providers}|${claude}`;
}

interface FileScanStats {
  fileHits: number;
  fileMisses: number;
  filesParsed: number;
}

function expandHome(path: string): string {
  if (path === "~") return NodeOS.homedir();
  if (/^~[\\/]/u.test(path)) {
    return NodePath.join(NodeOS.homedir(), path.slice(2));
  }
  return path;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await NodeFSP.access(path);
    return true;
  } catch {
    return false;
  }
}

async function existingPaths(paths: readonly string[]): Promise<string[]> {
  const checks = await Promise.all(paths.map(pathExists));
  return paths.filter((_, index) => checks[index]);
}

const TRANSCRIPT_EXTENSIONS = [".jsonl", ".jsonl.zst"] as const;

function isTranscriptFile(name: string): boolean {
  return TRANSCRIPT_EXTENSIONS.some((ext) => name.endsWith(ext));
}

function transcriptSessionIdFallback(filePath: string): string {
  const base = NodePath.basename(filePath);
  for (const ext of TRANSCRIPT_EXTENSIONS) {
    if (base.endsWith(ext)) return base.slice(0, -ext.length);
  }
  return base;
}

interface TranscriptLineReader {
  lines: NodeReadline.Interface;
  close(): void;
}

function openTranscriptLines(filePath: string): TranscriptLineReader | null {
  const compressed = filePath.endsWith(".jsonl.zst");
  if (compressed && typeof NodeZlib.createZstdDecompress !== "function") {
    return null;
  }
  const fileStream = NodeFS.createReadStream(
    filePath,
    compressed ? undefined : { encoding: "utf8" },
  );
  const decompressor = compressed ? NodeZlib.createZstdDecompress() : null;
  if (decompressor) {
    fileStream.on("error", (error) => decompressor.destroy(error));
    fileStream.pipe(decompressor);
    decompressor.setEncoding("utf8");
  }
  const lines = NodeReadline.createInterface({
    input: decompressor ?? fileStream,
    crlfDelay: Infinity,
  });
  return {
    lines,
    close() {
      lines.close();
      decompressor?.destroy();
      fileStream.destroy();
    },
  };
}

async function listTranscriptFiles(
  root: string,
  sinceMs: number,
): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const child = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(child);
        continue;
      }
      if (!isTranscriptFile(entry.name)) continue;
      try {
        const stats = await NodeFSP.stat(child);
        // Copies/restores can preserve mtime, but their ctime still identifies
        // them as newly materialized and prevents a cold cache from missing
        // in-window records.
        if (stats.mtimeMs >= sinceMs || stats.ctimeMs >= sinceMs) {
          found.push({
            path: child,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            ctimeMs: stats.ctimeMs,
          });
        }
      } catch {
        // vanished
      }
    }
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map((subdir) => walk(subdir)));
    }
  };
  await walk(root);
  return found;
}

async function readTranscriptRecords(
  filePath: string,
  provider: UsageProviderKind,
): Promise<UsageRecord[] | null> {
  const records: UsageRecord[] = [];
  const codexState = initialCodexScanState();
  const sessionIdFallback = transcriptSessionIdFallback(filePath);
  let projectPath = inferProjectPathFromTranscriptPath(filePath);
  let sawTranscriptCwd = false;
  const sessionTitles = new Map<string, { custom?: string; ai?: string }>();
  let reader: TranscriptLineReader | null = null;
  try {
    reader = openTranscriptLines(filePath);
    if (!reader) return null;

    for await (const line of reader.lines) {
      if (provider === "claude" && (line.includes('"custom-title"') || line.includes('"ai-title"'))) {
        try {
          const meta = JSON.parse(line);
          if (typeof meta.sessionId === "string") {
            const titles = sessionTitles.get(meta.sessionId) ?? {};
            if (meta.type === "custom-title" && typeof meta.customTitle === "string" && meta.customTitle.trim()) titles.custom = meta.customTitle.trim();
            if (meta.type === "ai-title" && typeof meta.aiTitle === "string" && meta.aiTitle.trim()) titles.ai = meta.aiTitle.trim();
            sessionTitles.set(meta.sessionId, titles);
          }
        } catch {
          // A malformed metadata line must not discard usage from the file.
        }
      }
      if (!sawTranscriptCwd) {
        const cwd = extractCwdFromLine(line);
        if (cwd) {
          projectPath = cwd;
          sawTranscriptCwd = true;
        }
      }

      if (provider === "codex") {
        if (!mightCarryUsage(line, provider) && !line.includes('"type"')) {
          continue;
        }
        const record = parseCodexLine(line, codexState);
        if (record) records.push(record);
        continue;
      }

      if (!mightCarryUsage(line, provider)) continue;
      const record =
        provider === "claude"
          ? parseClaudeLine(line)
          : parsePiLine(line, sessionIdFallback);
      if (record) records.push(record);
    }
    return records.map((record) => ({
      ...record,
      projectPath,
      sessionTitle: sessionTitles.get(record.sessionId)?.custom || sessionTitles.get(record.sessionId)?.ai || "",
    }));
  } catch {
    return null;
  } finally {
    reader?.close();
  }
}

function dedupeWithinFile(records: readonly UsageRecord[]): UsageRecord[] {
  const seen = new Set<string>();
  const out: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey === null) {
      out.push(record);
      continue;
    }
    if (seen.has(record.dedupeKey)) continue;
    seen.add(record.dedupeKey);
    out.push(record);
  }
  return out;
}

function dedupeAcrossFiles(records: readonly UsageRecord[]): UsageRecord[] {
  const seen = new Map<string, number>();
  const out: UsageRecord[] = [];
  for (const record of records) {
    if (record.dedupeKey === null) {
      out.push(record);
      continue;
    }
    // Claude Code forks copy the parent's lines under the fork's sessionId, and
    // Antigravity response ids are globally unique across sessions, so dedupe
    // across sessions and keep the original copy deterministically.
    const key =
      record.provider === "claude" || record.provider === "antigravity"
        ? `${record.provider}\0${record.dedupeKey}`
        : `${record.provider}\0${record.sessionId}\0${record.dedupeKey}`;
    const existing = seen.get(key);
    if (existing === undefined) {
      seen.set(key, out.length);
      out.push(record);
    } else if (prefersDuplicate(record, out[existing])) {
      out[existing] = record;
    }
  }
  return out;
}

function prefersDuplicate(candidate: UsageRecord, current: UsageRecord): boolean {
  if (current.forkCopy && !candidate.forkCopy) return true;
  if (!current.forkCopy && candidate.forkCopy) return false;
  if (candidate.provider !== "antigravity") return false;
  if (candidate.timestampMs !== current.timestampMs) {
    return candidate.timestampMs < current.timestampMs;
  }
  return candidate.sessionId < current.sessionId;
}

function windowStartMs(sinceDay: string): number {
  return Date.parse(`${sinceDay}T00:00:00Z`) - MTIME_SLACK_MS;
}

function claudeConfigDirs(dirs: readonly string[] | undefined): string[] {
  const configured = dirs && dirs.length > 0 ? dirs : ["~/.claude"];
  return [...new Set(configured.map((dir) => NodePath.resolve(expandHome(dir.trim()))))];
}

/** The `projects/` folder of a Claude config dir, or the dir itself if it is one. */
async function claudeProjectsDir(configDir: string): Promise<string | null> {
  const projects = NodePath.join(configDir, "projects");
  if (await pathExists(projects)) return projects;
  return NodePath.basename(configDir) === "projects" && (await pathExists(configDir))
    ? configDir
    : null;
}

async function resolveClaudeDirs(
  dirs?: readonly string[],
): Promise<string[]> {
  const found = await Promise.all(claudeConfigDirs(dirs).map(claudeProjectsDir));
  return [...new Set(found.filter((dir): dir is string => dir !== null))];
}

async function resolveCodexDirs(): Promise<string[]> {
  const home = process.env.CODEX_HOME?.trim()
    ? expandHome(process.env.CODEX_HOME.trim())
    : NodePath.join(NodeOS.homedir(), ".codex");
  return existingPaths([
    NodePath.join(home, "sessions"),
    NodePath.join(home, "archived_sessions"),
  ]);
}

async function resolvePiDirs(): Promise<string[]> {
  return existingPaths([
    NodePath.join(NodeOS.homedir(), ".bb", "pi-bridge-sessions"),
    NodePath.join(NodeOS.homedir(), ".pi", "agent", "sessions"),
  ]);
}

/** Where this machine's provider data was found, for the settings page. */
export interface SourceReport {
  /** Paths per provider, with the home directory shown as `~`. */
  detected: Record<UsageProviderKind, string[]>;
  /** Whether each configured Claude directory has a projects folder. */
  claudeDirs: { path: string; found: boolean }[];
}

export async function reportSources(options: {
  claudeDirs: readonly string[];
  /** Cursor is account-wide, so only the server's machine looks for it. */
  cursor: { databasePath: string } | null;
}): Promise<SourceReport> {
  const cursorPath = options.cursor
    ? expandHome(options.cursor.databasePath.trim() || defaultCursorDatabasePath())
    : null;
  const [claude, codex, pi, opencode, devin, antigravity, cursorFound, claudeDirs] = await Promise.all([
    resolveClaudeDirs(options.claudeDirs),
    resolveCodexDirs(),
    resolvePiDirs(),
    resolveOpenCodeDatabases(),
    resolveDevinDatabases(),
    resolveAntigravitySources(),
    cursorPath ? pathExists(cursorPath) : false,
    Promise.all(
      options.claudeDirs.map(async (path) => ({
        path,
        found: (await claudeProjectsDir(NodePath.resolve(expandHome(path.trim())))) !== null,
      })),
    ),
  ]);
  const home = NodeOS.homedir();
  const display = (paths: readonly string[]) =>
    paths.map((path) => displayHomePath(path, home));
  return {
    detected: {
      claude: display(claude),
      codex: display(codex),
      pi: display(pi),
      cursor: cursorFound && cursorPath ? display([cursorPath]) : [],
      opencode: display(opencode.map((database) => database.path)),
      devin: display(devin.map((database) => database.path)),
      antigravity: display(antigravity.conversationDirs),
    },
    claudeDirs,
  };
}

type BaseScan = PersistedBaseScan;

export class UsageScanner {
  private fileCache: ScanCache = new Map();
  private cachesLoaded = false;
  private fileCacheDirty = false;
  private baseCacheDirty = false;
  private rates: RateTable = new Map();
  private ratesFetchedAtMs: number | null = null;
  private ratesContentKey = "0:0";
  private ratesStatus: UsageSummary["pricing"]["status"] = "unavailable";
  private readonly ratesCachePath: string;
  private readonly scanCachePath: string;
  private readonly baseCachePath: string;
  private baseScan: BaseScan | null = null;
  private antigravitySummaries: {
    statKey: string;
    map: Map<string, AntigravitySummary>;
  } | null = null;
  private readonly databases: DatabaseReads;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private loadPromise: Promise<void> | null = null;
  /** Serialize reads so force/clear cannot race an in-flight walk. */
  private readChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: UsageScanDeps) {
    this.ratesCachePath = usageDataPath(RATES_CACHE_FILE, deps.dataDir);
    this.scanCachePath = usageDataPath(SCAN_CACHE_FILE, deps.dataDir);
    this.baseCachePath = usageDataPath(BASE_CACHE_FILE, deps.dataDir);
    this.databases = new DatabaseReads(usageDataPath(DEVIN_CACHE_FILE, deps.dataDir));
  }

  private log(message: string): void {
    this.deps.log?.(message);
  }

  private async ensureCachesLoaded(): Promise<void> {
    if (this.cachesLoaded) return;
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }
    this.loadPromise = (async () => {
      const [scanRaw, baseRaw] = await Promise.all([
        NodeFSP.readFile(this.scanCachePath, "utf8").catch(() => null),
        NodeFSP.readFile(this.baseCachePath, "utf8").catch(() => null),
        this.databases.load(),
      ]);
      if (scanRaw) {
        try {
          this.fileCache = decodeScanCache(JSON.parse(scanRaw));
          this.log(`loaded scan cache (${this.fileCache.size} files)`);
        } catch {
          this.fileCache = new Map();
        }
      } else {
        this.fileCache = new Map();
      }
      if (baseRaw) {
        try {
          this.baseScan = decodeBaseCache(JSON.parse(baseRaw));
          if (this.baseScan) {
            this.log(
              `loaded base cache ${this.baseScan.sinceDay}..${this.baseScan.untilDay}`,
            );
          }
        } catch {
          this.baseScan = null;
        }
      }
      this.cachesLoaded = true;
      this.loadPromise = null;
    })();
    await this.loadPromise;
  }

  private async persistCaches(): Promise<void> {
    await Promise.all([this.databases.persist(), this.persistParseCaches()]);
  }

  private async persistParseCaches(): Promise<void> {
    if (!this.fileCacheDirty && !this.baseCacheDirty) return;
    await NodeFSP.mkdir(this.deps.dataDir, { recursive: true });
    const writes: Promise<void>[] = [];
    if (this.fileCacheDirty) {
      writes.push(
        NodeFSP.writeFile(
          this.scanCachePath,
          JSON.stringify(encodeScanCache(this.fileCache)),
        ).then(() => {
          this.fileCacheDirty = false;
          this.log(`persisted scan cache (${this.fileCache.size} files)`);
        }),
      );
    }
    if (this.baseCacheDirty && this.baseScan) {
      writes.push(
        NodeFSP.writeFile(
          this.baseCachePath,
          JSON.stringify(encodeBaseCache(this.baseScan)),
        ).then(() => {
          this.baseCacheDirty = false;
          this.log(
            `persisted base cache ${this.baseScan!.sinceDay}..${this.baseScan!.untilDay}`,
          );
        }),
      );
    }
    await Promise.all(writes);
  }

  /**
   * Write caches a little later so a burst of rescans (an agent writing its
   * transcript every few seconds) rewrites the multi-megabyte parse cache once.
   * Dispose flushes whatever is still pending.
   */
  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush().catch((error: unknown) => {
        this.log(`could not persist usage caches: ${String(error)}`);
      });
    }, PERSIST_DELAY_MS);
    this.persistTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    // Share the read queue so a dispose-triggered flush cannot snapshot cache
    // state while a scan is still mutating it.
    await this.serialize(() => this.persistCaches());
  }

  /** Run `task` after every queued read so force/clear cannot race a walk. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.readChain.then(task);
    this.readChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async clearDurableCaches(): Promise<void> {
    this.fileCache = new Map();
    this.fileCacheDirty = false;
    this.baseScan = null;
    this.baseCacheDirty = false;
    this.antigravitySummaries = null;
    await Promise.all([
      NodeFSP.unlink(this.scanCachePath).catch(() => undefined),
      NodeFSP.unlink(this.baseCachePath).catch(() => undefined),
      this.databases.clear(),
    ]);
    this.log("cleared durable scan + base caches");
  }

  private async ensureRates(): Promise<void> {
    const now = Date.now();
    if (
      this.ratesFetchedAtMs !== null &&
      now - this.ratesFetchedAtMs < RATES_TTL_MS
    ) {
      return;
    }

    if (this.ratesFetchedAtMs === null) {
      try {
        const raw = await NodeFSP.readFile(this.ratesCachePath, "utf8");
        const cached = JSON.parse(raw) as {
          fetchedAtMs?: number;
          document?: unknown;
        };
        if (
          typeof cached.fetchedAtMs === "number" &&
          cached.document !== undefined
        ) {
          const parsed = parseRateTable(cached.document);
          if (parsed.size > 0) {
            this.rates = parsed;
            this.ratesFetchedAtMs = cached.fetchedAtMs;
            this.ratesContentKey = rateTableKey(parsed);
            this.ratesStatus = "cached";
            if (now - cached.fetchedAtMs < RATES_TTL_MS) return;
          }
        }
      } catch {
        // no cache
      }
    }

    const previousKey = this.ratesKey();
    try {
      const response = await fetch(LITELLM_RATES_URL, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const document = await response.json();
      const parsed = parseRateTable(document);
      if (parsed.size === 0) return;
      this.rates = parsed;
      this.ratesFetchedAtMs = now;
      this.ratesContentKey = rateTableKey(parsed);
      this.ratesStatus = "fresh";
      await NodeFSP.mkdir(NodePath.dirname(this.ratesCachePath), {
        recursive: true,
      });
      await NodeFSP.writeFile(
        this.ratesCachePath,
        JSON.stringify({ fetchedAtMs: now, document }),
      );
      // Only drop the priced base when priced model rates actually change.
      if (this.ratesKey() !== previousKey) {
        this.baseScan = null;
        this.baseCacheDirty = true;
      }
    } catch {
      if (this.rates.size > 0) {
        this.ratesStatus = "cached";
      }
    }
  }

  /** Content identity for the loaded rate table (not fetch freshness). */
  private ratesKey(): string {
    return this.ratesContentKey;
  }

  /**
   * Restored/copied transcripts can have stale mtimes. Find cached paths under
   * `roots` whose parsed records still land in the window so callers can
   * re-stat them without resurrecting deletions.
   */
  private cachedRestoredPaths(
    roots: readonly string[],
    alreadyFound: ReadonlySet<string>,
    sinceDay: string,
    untilDay: string,
    timeZone: string,
    provider?: UsageProviderKind,
  ): string[] {
    const paths: string[] = [];
    for (const [path, entry] of this.fileCache) {
      if (alreadyFound.has(path)) continue;
      if (provider && entry.provider !== provider) continue;
      if (!roots.some((root) => isPathWithin(path, root))) continue;
      const inWindow = entry.records.some((record) => {
        if (isIgnoredUsageModel(record.model)) return false;
        const day = dayInTimeZone(record.timestampMs, timeZone);
        return day >= sinceDay && day <= untilDay;
      });
      if (inWindow) paths.push(path);
    }
    return paths;
  }

  private async collectFiles(
    roots: readonly string[],
    sinceMs: number,
    sinceDay: string,
    untilDay: string,
    timeZone: string,
  ): Promise<{ files: TranscriptFile[]; roots: string[] }> {
    if (roots.length === 0) return { files: [], roots: [] };
    const byPath = new Map<string, TranscriptFile>();
    const listed = await Promise.all(
      roots.map((root) => listTranscriptFiles(root, sinceMs)),
    );
    for (const files of listed) {
      for (const file of files) byPath.set(file.path, file);
    }

    const candidates = this.cachedRestoredPaths(
      roots,
      new Set(byPath.keys()),
      sinceDay,
      untilDay,
      timeZone,
    );
    const restored = await Promise.all(
      candidates.map(async (path) => {
        try {
          const stats = await NodeFSP.stat(path);
          if (!stats.isFile()) return null;
          return {
            path,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            ctimeMs: stats.ctimeMs,
          };
        } catch {
          return null;
        }
      }),
    );
    for (const file of restored) {
      if (file) byPath.set(file.path, file);
    }

    return { files: [...byPath.values()], roots: [...roots] };
  }

  private async collectAntigravityFiles(
    roots: readonly string[],
    sinceMs: number,
    sinceDay: string,
    untilDay: string,
    timeZone: string,
  ): Promise<{ files: AntigravityConversationFile[]; roots: string[] }> {
    if (roots.length === 0) return { files: [], roots: [] };
    const byPath = new Map<string, AntigravityConversationFile>();
    const listed = await Promise.all(
      roots.map((root) => listAntigravityConversations(root, sinceMs)),
    );
    for (const files of listed) {
      for (const file of files) byPath.set(file.path, file);
    }

    const candidates = this.cachedRestoredPaths(
      roots,
      new Set(byPath.keys()),
      sinceDay,
      untilDay,
      timeZone,
      "antigravity",
    );
    const restored = await Promise.all(candidates.map(statAntigravityConversation));
    for (const file of restored) {
      if (file) byPath.set(file.path, file);
    }

    return { files: [...byPath.values()], roots: [...roots] };
  }

  private async loadAntigravitySummaries(
    summaryDatabases: readonly SqliteDatabase[],
  ): Promise<Map<string, AntigravitySummary>> {
    if (summaryDatabases.length === 0) return new Map();
    const statKey = fingerprintFiles(summaryDatabases.flatMap((db) => db.stat));
    if (this.antigravitySummaries?.statKey === statKey) {
      return this.antigravitySummaries.map;
    }
    const { summaries, complete } = await readAntigravitySummaries(summaryDatabases);
    if (complete) this.antigravitySummaries = { statKey, map: summaries };
    return summaries;
  }

  private async recordsForAntigravity(
    files: readonly AntigravityConversationFile[],
    summaryDatabases: readonly SqliteDatabase[],
    sinceDay: string,
    untilDay: string,
    timeZone: string,
  ): Promise<{
    records: UsageRecord[];
    source: UsageSource;
    stats: FileScanStats;
  }> {
    const records: UsageRecord[] = [];
    const sessions = new Set<string>();
    const messages: string[] = [];
    const stats: FileScanStats = {
      fileHits: 0,
      fileMisses: 0,
      filesParsed: 0,
    };
    let skippedFiles = 0;

    const summaries =
      files.length > 0
        ? await this.loadAntigravitySummaries(summaryDatabases)
        : new Map<string, AntigravitySummary>();

    for (const file of files) {
      const cached = this.fileCache.get(file.path);
      let fileRecords: UsageRecord[];
      if (
        cached &&
        cached.size === file.size &&
        cached.mtimeMs === file.mtimeMs &&
        cached.ctimeMs === file.ctimeMs &&
        cached.provider === "antigravity"
      ) {
        fileRecords = cached.records;
        stats.fileHits += 1;
      } else {
        stats.fileMisses += 1;
        const parsed = await readAntigravityConversation(file.path);
        if (!parsed.ok) {
          skippedFiles += 1;
          messages.push(parsed.message);
          continue;
        }
        fileRecords = dedupeWithinFile(parsed.records).filter(
          (record) => !isIgnoredUsageModel(record.model),
        );
        this.fileCache.set(file.path, {
          size: file.size,
          mtimeMs: file.mtimeMs,
          ctimeMs: file.ctimeMs,
          provider: "antigravity",
          records: fileRecords,
        });
        this.fileCacheDirty = true;
        stats.filesParsed += 1;
      }

      for (const record of fileRecords) {
        if (isIgnoredUsageModel(record.model)) continue;
        const day = dayInTimeZone(record.timestampMs, timeZone);
        if (day < sinceDay || day > untilDay) continue;
        const summary = summaries.get(record.sessionId);
        const sessionTitle = summary?.title || record.sessionTitle || "";
        const projectPath = record.projectPath || summary?.projectPath || "";
        records.push(
          sessionTitle === (record.sessionTitle ?? "") && projectPath === record.projectPath
            ? record
            : { ...record, sessionTitle, projectPath },
        );
        if (record.sessionId) sessions.add(record.sessionId);
      }
    }

    return {
      records,
      stats,
      source: {
        provider: "antigravity",
        path: "(pending)",
        status:
          files.length === 0
            ? "missing"
            : skippedFiles === 0
              ? "ok"
              : skippedFiles === files.length
                ? "failed"
                : "partial",
        scannedFiles: files.length - skippedFiles,
        skippedFiles,
        distinctSessions: sessions.size,
        message: messages.length > 0 ? messages.join(" ") : null,
      },
    };
  }

  private async recordsForFiles(
    provider: UsageProviderKind,
    files: readonly TranscriptFile[],
    sinceDay: string,
    untilDay: string,
    timeZone: string,
  ): Promise<{
    records: UsageRecord[];
    source: UsageSource;
    stats: FileScanStats;
  }> {
    const records: UsageRecord[] = [];
    const sessions = new Set<string>();
    const stats: FileScanStats = {
      fileHits: 0,
      fileMisses: 0,
      filesParsed: 0,
    };
    let skippedFiles = 0;
    let failed = false;

    for (const file of files) {
      const cached = this.fileCache.get(file.path);
      let fileRecords: UsageRecord[];
      if (
        cached &&
        cached.size === file.size &&
        cached.mtimeMs === file.mtimeMs &&
        cached.ctimeMs === file.ctimeMs &&
        cached.provider === provider
      ) {
        fileRecords = cached.records;
        stats.fileHits += 1;
      } else {
        stats.fileMisses += 1;
        const parsed = await readTranscriptRecords(file.path, provider);
        if (parsed === null) {
          skippedFiles += 1;
          failed = true;
          continue;
        }
        fileRecords = dedupeWithinFile(parsed).filter(
          (record) => !isIgnoredUsageModel(record.model),
        );
        this.fileCache.set(file.path, {
          size: file.size,
          mtimeMs: file.mtimeMs,
          ctimeMs: file.ctimeMs,
          provider,
          records: fileRecords,
        });
        this.fileCacheDirty = true;
        stats.filesParsed += 1;
      }

      for (const record of fileRecords) {
        if (isIgnoredUsageModel(record.model)) continue;
        const day = dayInTimeZone(record.timestampMs, timeZone);
        if (day < sinceDay || day > untilDay) continue;
        records.push(record);
        if (record.sessionId) sessions.add(record.sessionId);
      }
    }

    return {
      records,
      stats,
      source: {
        provider,
        path: "(pending)",
        status: failed ? "partial" : files.length === 0 ? "missing" : "ok",
        scannedFiles: files.length - skippedFiles,
        skippedFiles,
        distinctSessions: sessions.size,
        message: null,
      },
    };
  }

  private async recordsForCursor(
    options: CursorScanOptions | undefined,
    sinceDay: string,
    untilDay: string,
    timeZone: string,
  ): Promise<{
    records: UsageRecord[];
    source: UsageSource;
    fetchedAtMs: number | null;
  }> {
    if (!options?.enabled) {
      return {
        records: [],
        source: {
          provider: "cursor",
          path: "(disabled)",
          status: "missing",
          scannedFiles: 0,
          skippedFiles: 0,
          distinctSessions: 0,
          message: "Cursor usage is disabled in plugin settings.",
        },
        fetchedAtMs: null,
      };
    }

    const auth = await readCursorAuth({ databasePath: options.databasePath });
    if (auth.auth === null) {
      return {
        records: [],
        source: {
          provider: "cursor",
          path: auth.databasePath,
          status: auth.status === "missing" ? "missing" : "failed",
          scannedFiles: 0,
          skippedFiles: 0,
          distinctSessions: 0,
          message: auth.message,
        },
        fetchedAtMs: null,
      };
    }

    const result = await fetchCursorUsage({
      cookie: auth.auth.cookie,
      startDateMs: localDayStartMs(sinceDay, timeZone),
      endDateMs: localDayEndMs(untilDay, timeZone),
    });
    return {
      records: result.records,
      source: {
        provider: "cursor",
        path: auth.databasePath,
        status: result.status,
        scannedFiles: result.fetchedEvents > 0 ? 1 : 0,
        skippedFiles: 0,
        distinctSessions: 0,
        message: result.message,
      },
      fetchedAtMs: result.status === "ok" ? Date.now() : null,
    };
  }

  private async recordsForDatabases(
    provider: "opencode" | "devin",
    databases: readonly SqliteDatabase[],
    sinceMs: number,
    sinceDay: string,
    untilDay: string,
    timeZone: string,
  ): Promise<{ records: UsageRecord[]; source: UsageSource }> {
    const records: UsageRecord[] = [];
    const sessions = new Set<string>();
    const messages: string[] = [];
    let skippedFiles = 0;

    for (const database of databases) {
      const result = await this.databases.read(provider, database, sinceMs);
      if (!result.ok) {
        skippedFiles += 1;
        messages.push(result.message);
        continue;
      }
      for (const record of result.records) {
        if (isIgnoredUsageModel(record.model)) continue;
        const day = dayInTimeZone(record.timestampMs, timeZone);
        if (day < sinceDay || day > untilDay) continue;
        records.push(record);
        if (record.sessionId) sessions.add(record.sessionId);
      }
    }

    return {
      records,
      source: {
        provider,
        path: databases.map((database) => database.path).join(", ") || "(none)",
        status:
          databases.length === 0
            ? "missing"
            : skippedFiles === 0
              ? "ok"
              : skippedFiles === databases.length
                ? "failed"
                : "partial",
        scannedFiles: databases.length - skippedFiles,
        skippedFiles,
        distinctSessions: sessions.size,
        message: messages.length > 0 ? messages.join(" ") : null,
      },
    };
  }

  private coveringWindow(input: ScanOptions): {
    sinceDay: string;
    untilDay: string;
    timeZone: string;
  } {
    const ninety = makeWindow(BASE_WINDOW_DAYS, new Date(), input.timeZone);
    return {
      sinceDay:
        input.sinceDay < ninety.sinceDay ? input.sinceDay : ninety.sinceDay,
      untilDay:
        input.untilDay > ninety.untilDay ? input.untilDay : ninety.untilDay,
      timeZone: input.timeZone,
    };
  }

  private baseCovers(
    base: BaseScan,
    input: ScanOptions,
    ratesKey: string,
  ): boolean {
    const cursorEnabled = input.cursor?.enabled === true;
    const cursorSource = base.sources.find(
      (source) => source.provider === "cursor",
    );
    return (
      base.timeZone === input.timeZone &&
      base.ratesKey === ratesKey &&
      base.cursorEnabled === cursorEnabled &&
      base.sourcesKey === sourcesKey(input) &&
      (!cursorEnabled ||
        (cursorSource?.status === "ok" &&
          base.cursorDatabasePath === cursorDatabasePath(input.cursor) &&
          base.cursorFetchedAtMs !== null &&
          Date.now() - base.cursorFetchedAtMs < CURSOR_BASE_TTL_MS)) &&
      base.sinceDay <= input.sinceDay &&
      base.untilDay >= input.untilDay
    );
  }

  /** A transient database read failure must not stick until its files change. */
  private databasesReadable(base: BaseScan): boolean {
    return (["opencode", "devin", "antigravity"] as const).every((provider) => {
      const source = base.sources.find((entry) => entry.provider === provider);
      return (
        source !== undefined &&
        source.status !== "failed" &&
        source.status !== "partial"
      );
    });
  }

  /**
   * This machine's covering scan (at least 90 days, plus the requested
   * window). Callers slice it to a window and merge it with other machines'.
   */
  readScan(input: ScanOptions): Promise<MachineScan> {
    return this.serialize(async () => {
      const started = Date.now();
      const { base, summaryHit } = await this.refreshBase(input);
      const sessionsByDay: Record<string, string[]> = {};
      for (const [day, ids] of base.sessionsByDay) sessionsByDay[day] = [...ids];
      return {
        sinceDay: base.sinceDay,
        untilDay: base.untilDay,
        timeZone: base.timeZone,
        computedAtMs: base.computedAtMs,
        buckets: base.buckets,
        sessionsByDay,
        sources: base.sources,
        pricing: base.pricing,
        fileCount: base.fileCount,
        fileHits: summaryHit ? base.fileCount : base.fileHits,
        fileMisses: summaryHit ? 0 : base.fileMisses,
        filesParsed: summaryHit ? 0 : base.filesParsed,
        summaryHit,
        scanDurationMs: Date.now() - started,
      };
    });
  }

  /** Refresh (or reuse) the covering base scan; callers hold `readChain`. */
  private async refreshBase(
    input: ScanOptions,
  ): Promise<{ base: BaseScan; summaryHit: boolean }> {
    const started = Date.now();
    await this.ensureCachesLoaded();

    if (input.force) {
      await this.clearDurableCaches();
      this.cachesLoaded = true;
    }

    await this.ensureRates();

    const ratesKey = this.ratesKey();
    const cover = this.coveringWindow(input);
    const base = this.baseScan;
    const stale = !base || Date.now() - base.computedAtMs >= BASE_HOT_TTL_MS;

    // Hot path: reuse the in-memory base only while it is fresh. After the
    // hot TTL, even 7/30 narrows must walk + fingerprint so new transcripts
    // are not stuck until a 90-day request or manual refresh.
    if (
      !input.force &&
      base &&
      this.baseCovers(base, input, ratesKey) &&
      this.databasesReadable(base) &&
      !stale
    ) {
      return { base, summaryHit: true };
    }

    const sinceMs = windowStartMs(cover.sinceDay);
    const enabled = new Set(input.providers ?? PROVIDER_ORDER);
    const when = <T,>(provider: UsageProviderKind, resolve: () => Promise<T[]>) =>
      enabled.has(provider) ? resolve() : Promise.resolve([] as T[]);
    const emptyAntigravity: AntigravitySources = {
      conversationDirs: [],
      summaryDatabases: [],
    };
    const [claudeDirs, codexDirs, piDirs, openCodeDatabases, devinDatabases, antigravitySources] =
      await Promise.all([
        when("claude", () => resolveClaudeDirs(input.claudeDirs)),
        when("codex", resolveCodexDirs),
        when("pi", resolvePiDirs),
        when("opencode", () => resolveOpenCodeDatabases()),
        when("devin", () => resolveDevinDatabases()),
        enabled.has("antigravity")
          ? resolveAntigravitySources()
          : Promise.resolve(emptyAntigravity),
      ]);

    const [claudeFiles, codexFiles, piFiles, antigravityFiles] = await Promise.all([
      this.collectFiles(
        claudeDirs,
        sinceMs,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.collectFiles(
        codexDirs,
        sinceMs,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.collectFiles(
        piDirs,
        sinceMs,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.collectAntigravityFiles(
        antigravitySources.conversationDirs,
        sinceMs,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
    ]);

    const allFiles = [
      ...claudeFiles.files,
      ...codexFiles.files,
      ...piFiles.files,
      ...antigravityFiles.files,
    ];
    // OpenCode, Devin, and Antigravity keep usage in SQLite; db + WAL stats
    // stand in for files so live WAL writes invalidate the base cache.
    const fingerprint = fingerprintFiles([
      ...claudeFiles.files,
      ...codexFiles.files,
      ...piFiles.files,
      ...antigravityFiles.files.flatMap((file) => file.stat),
      ...antigravitySources.summaryDatabases.flatMap((database) => database.stat),
      ...openCodeDatabases.flatMap((database) => database.stat),
      ...devinDatabases.flatMap((database) => database.stat),
    ]);

    // Disk/memory base still valid — touch TTL, skip parse + re-aggregate.
    if (
      !input.force &&
      base &&
      this.baseCovers(base, input, ratesKey) &&
      this.databasesReadable(base) &&
      base.fingerprint === fingerprint
    ) {
      base.computedAtMs = Date.now();
      this.log(
        `usage base fingerprint hit in ${Date.now() - started}ms (${allFiles.length} files)`,
      );
      return { base, summaryHit: true };
    }

    // Local transcript changes do not expire Cursor's independently fetched
    // account usage. Reuse its priced buckets only for a covered window with
    // unchanged rates/settings and a successful, unexpired fetch.
    const cachedCursorSource =
      !input.force &&
      base &&
      this.baseCovers(base, { ...cover, cursor: input.cursor }, ratesKey)
        ? base.sources.find(
            (source) => source.provider === "cursor" && source.status === "ok",
          )
        : undefined;

    const [claude, codex, pi, cursor, openCode, devin, antigravity] = await Promise.all([
      this.recordsForFiles(
        "claude",
        claudeFiles.files,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.recordsForFiles(
        "codex",
        codexFiles.files,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.recordsForFiles(
        "pi",
        piFiles.files,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      cachedCursorSource
        ? Promise.resolve({
            records: [],
            source: cachedCursorSource,
            fetchedAtMs: base!.cursorFetchedAtMs,
          })
        : this.recordsForCursor(
            input.cursor,
            cover.sinceDay,
            cover.untilDay,
            cover.timeZone,
          ),
      this.recordsForDatabases(
        "opencode",
        openCodeDatabases,
        sinceMs,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.recordsForDatabases(
        "devin",
        devinDatabases,
        sinceMs,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
      this.recordsForAntigravity(
        antigravityFiles.files,
        antigravitySources.summaryDatabases,
        cover.sinceDay,
        cover.untilDay,
        cover.timeZone,
      ),
    ]);

    finalizeSource(claude.source, claudeDirs);
    finalizeSource(codex.source, codexDirs);
    finalizeSource(pi.source, piDirs);
    finalizeSource(antigravity.source, antigravitySources.conversationDirs);

    const walkedRoots = [
      ...claudeFiles.roots,
      ...codexFiles.roots,
      ...piFiles.roots,
      ...antigravityFiles.roots,
    ];
    const livePaths = new Set(allFiles.map((file) => file.path));
    const retentionCutoffMs =
      Date.now() - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const removed = pruneScanCache(this.fileCache, {
      livePaths,
      walkedRoots,
      retentionCutoffMs,
    });
    if (removed > 0) this.fileCacheDirty = true;

    const fileHits =
      claude.stats.fileHits +
      codex.stats.fileHits +
      pi.stats.fileHits +
      antigravity.stats.fileHits;
    const fileMisses =
      claude.stats.fileMisses +
      codex.stats.fileMisses +
      pi.stats.fileMisses +
      antigravity.stats.fileMisses;
    const filesParsed =
      claude.stats.filesParsed +
      codex.stats.filesParsed +
      pi.stats.filesParsed +
      antigravity.stats.filesParsed;

    const allRecords = dedupeAcrossFiles([
      ...claude.records,
      ...codex.records,
      ...pi.records,
      ...cursor.records,
      ...openCode.records,
      ...devin.records,
      ...antigravity.records,
    ]);
    const { buckets, sessionsByDay } = aggregateBuckets(
      allRecords,
      this.rates,
      cover.timeZone,
    );
    if (cachedCursorSource) {
      buckets.push(
        ...base!.buckets.filter(
          (bucket) =>
            bucket.provider === "cursor" &&
            bucket.day >= cover.sinceDay &&
            bucket.day <= cover.untilDay,
        ),
      );
    }

    const pricing: UsageSummary["pricing"] = {
      status: this.ratesStatus,
      source: LITELLM_RATES_URL,
      fetchedAt:
        this.ratesFetchedAtMs === null
          ? null
          : new Date(this.ratesFetchedAtMs).toISOString(),
      knownModels: this.rates.size,
    };

    this.baseScan = {
      sinceDay: cover.sinceDay,
      untilDay: cover.untilDay,
      timeZone: cover.timeZone,
      fingerprint,
      ratesKey,
      computedAtMs: Date.now(),
      buckets,
      sources: [
        claude.source,
        codex.source,
        pi.source,
        cursor.source,
        openCode.source,
        devin.source,
        antigravity.source,
      ],
      pricing,
      sessionsByDay,
      cursorEnabled: input.cursor?.enabled === true,
      cursorDatabasePath: cursorDatabasePath(input.cursor),
      sourcesKey: sourcesKey(input),
      cursorFetchedAtMs: cursor.fetchedAtMs,
      fileCount: allFiles.length,
      fileHits,
      fileMisses,
      filesParsed,
    };
    this.baseCacheDirty = true;
    this.schedulePersist();

    this.log(
      `scanned usage base ${cover.sinceDay}..${cover.untilDay} in ${Date.now() - started}ms ` +
        `(${fileHits} cache hits, ${filesParsed} parsed, ${this.baseScan.buckets.length} buckets)`,
    );

    return { base: this.baseScan, summaryHit: false };
  }
}

/** Stable key over priced model rates — ignores fetch timestamps. */
function rateTableKey(rates: RateTable): string {
  const parts = [...rates.entries()]
    .map(([model, rate]) => `${model}:${rateKey(rate)}`)
    .sort();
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

function aggregateBuckets(
  records: readonly UsageRecord[],
  rates: RateTable,
  timeZone: string,
): { buckets: UsageBucket[]; sessionsByDay: Map<string, Set<string>> } {
  const map = new Map<
    string,
    {
      bucket: UsageBucket;
      sessionIds: Set<string>;
    }
  >();
  const sessionsByDay = new Map<string, Set<string>>();
  const sessionTitles = new Map<string, string>();
  for (const record of records) {
    if (record.sessionTitle) sessionTitles.set(`${record.provider}\0${record.sessionId}`, record.sessionTitle);
  }

  for (const record of records) {
    const day = dayInTimeZone(record.timestampMs, timeZone);
    if (record.sessionId) {
      let daySessions = sessionsByDay.get(day);
      if (!daySessions) {
        daySessions = new Set();
        sessionsByDay.set(day, daySessions);
      }
      daySessions.add(record.sessionId);
    }
    const priced = priceUsage(rates, record);
    // A model/day can mix provider-reported, priced, and unpriced records.
    // Keep these buckets homogeneous so cost-quality shares count records
    // rather than inheriting the strongest source of a neighboring record.
    const projectPath =
      record.provider === "cursor"
        ? CURSOR_ACCOUNT_PROJECT_PATH
        : record.projectPath;
    const sessionId = record.provider === "cursor" ? "" : record.sessionId;
    const key = `${day}\0${record.provider}\0${record.model}\0${projectPath}\0${priced.costSource}\0${sessionId}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        bucket: {
          day,
          provider: record.provider,
          model: record.model,
          projectPath,
          sessionId,
          sessionTitle: sessionTitles.get(`${record.provider}\0${sessionId}`) ?? "",
          totals: { ...EMPTY_TOTALS },
          costUsd: 0,
          cacheSavingsUsd: 0,
          costSource: priced.costSource,
          records: 0,
          unpricedRecords: 0,
          sessions: 0,
        },
        sessionIds: new Set(),
      };
      map.set(key, entry);
    }

    entry.bucket.totals = addTotals(entry.bucket.totals, record.totals);
    entry.bucket.costUsd += priced.costUsd;
    entry.bucket.cacheSavingsUsd += cacheSavingsUsd(
      rates,
      record.model,
      record.totals,
    );
    entry.bucket.records += 1;
    if (priced.costSource === "unpriced") entry.bucket.unpricedRecords += 1;
    if (record.sessionId) entry.sessionIds.add(record.sessionId);

  }

  const buckets = [...map.values()]
    .map(({ bucket, sessionIds }) => ({
      ...bucket,
      sessions: sessionIds.size,
    }))
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model) ||
        a.projectPath.localeCompare(b.projectPath),
    );
  return { buckets, sessionsByDay };
}

function finalizeSource(source: UsageSource, roots: readonly string[]): void {
  source.path = roots.join(", ") || "(none)";
  if (roots.length === 0) source.status = "missing";
}
