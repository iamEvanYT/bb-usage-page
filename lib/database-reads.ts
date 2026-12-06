import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  decodeDevinSnapshot,
  encodeDevinSnapshot,
  readDevinRecords,
  type DevinSnapshot,
} from "./devin";
import { readOpenCodeRecords } from "./opencode";
import { fingerprintFiles } from "./scan-cache";
import type { SqliteDatabase } from "./sqlite";
import type { UsageRecord } from "./types";

export type DatabaseProvider = "opencode" | "devin";

export type DatabaseReadResult =
  | { ok: true; records: readonly UsageRecord[] }
  | { ok: false; message: string };

interface CachedRead {
  /** Database + WAL sizes and times when it was read; "" forces a read. */
  statKey: string;
  sinceMs: number;
  records: readonly UsageRecord[];
  /** Where Devin's next read continues from. */
  devin?: DevinSnapshot;
}

/**
 * Usage read from the OpenCode and Devin SQLite databases. Their message
 * tables have no index on time, so a full read scans the whole table. A read
 * is reused while the database files are unchanged, and Devin otherwise reads
 * only rows added since its last snapshot, which is kept on disk so a restart
 * does not read everything again.
 */
export class DatabaseReads {
  private cache = new Map<string, CachedRead>();
  private dirty = false;

  constructor(private readonly snapshotPath: string) {}

  async read(
    provider: DatabaseProvider,
    database: SqliteDatabase,
    sinceMs: number,
  ): Promise<DatabaseReadResult> {
    const statKey = fingerprintFiles(database.stat);
    const key = cacheKey(provider, database.path);
    const cached = this.cache.get(key);
    if (cached && cached.statKey === statKey && cached.sinceMs <= sinceMs) {
      return { ok: true, records: cached.records };
    }

    if (provider === "opencode") {
      const result = await readOpenCodeRecords(database.path, sinceMs);
      if (result.ok) this.cache.set(key, { statKey, sinceMs, records: result.records });
      else this.cache.delete(key);
      return result;
    }

    // A failed Devin read keeps its snapshot; the next read continues from it.
    const result = await readDevinRecords(database.path, sinceMs, cached?.devin);
    if (result.ok) {
      const { snapshot } = result;
      this.cache.set(key, { statKey, sinceMs: snapshot.sinceMs, records: snapshot.records, devin: snapshot });
      this.dirty = true;
    }
    return result;
  }

  /**
   * Restore Devin snapshots saved before a restart. Their databases have
   * changed since, so each is read again, but only from where it left off.
   */
  async load(): Promise<void> {
    let document: { databases?: Record<string, unknown> };
    try {
      document = JSON.parse(await NodeFSP.readFile(this.snapshotPath, "utf8"));
    } catch {
      return; // None yet, or unreadable: Devin is read in full once.
    }
    for (const [path, encoded] of Object.entries(document.databases ?? {})) {
      const snapshot = decodeDevinSnapshot(encoded);
      if (!snapshot) continue;
      this.cache.set(cacheKey("devin", path), {
        statKey: "",
        sinceMs: snapshot.sinceMs,
        records: snapshot.records,
        devin: snapshot,
      });
    }
  }

  async persist(): Promise<void> {
    if (!this.dirty) return;
    const databases: Record<string, unknown> = {};
    for (const [key, entry] of this.cache) {
      if (entry.devin) databases[pathFromCacheKey(key)] = encodeDevinSnapshot(entry.devin);
    }
    this.dirty = false;
    try {
      await NodeFSP.mkdir(NodePath.dirname(this.snapshotPath), { recursive: true });
      await NodeFSP.writeFile(this.snapshotPath, JSON.stringify({ databases }));
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  /** Forget every read, in memory and on disk. */
  async clear(): Promise<void> {
    this.cache = new Map();
    this.dirty = false;
    await NodeFSP.unlink(this.snapshotPath).catch(() => undefined);
  }
}

function cacheKey(provider: DatabaseProvider, path: string): string {
  return `${provider}\0${path}`;
}

function pathFromCacheKey(key: string): string {
  return key.slice(key.indexOf("\0") + 1);
}
