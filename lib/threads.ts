import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ThreadTotals, UsageProviderKind } from "./types";

export type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

const PROVIDERS: Record<string, UsageProviderKind> = {
  codex: "codex",
  "claude-code": "claude",
  claude: "claude",
  pi: "pi",
  opencode2: "opencode",
  opencode: "opencode",
  devin: "devin",
  "acp-antigravity": "antigravity",
  antigravity: "antigravity",
};

export function applyThreadCatalog(
  rows: readonly ThreadTotals[],
  catalog: ReadonlyMap<string, { id: string; title: string } | null>,
): ThreadTotals[] {
  const merged = new Map<string, ThreadTotals>();
  for (const row of rows) {
    const thread = catalog.get(`${row.provider}\0${row.sessionId}`);
    const key = thread ? `thread:${thread.id}` : `${row.provider}\0${row.sessionId}`;
    const existing = merged.get(key);
    if (existing) {
      existing.costUsd += row.costUsd;
      existing.totalTokens += row.totalTokens;
      existing.records += row.records;
      existing.costShare += row.costShare;
    } else {
      merged.set(key, {
        ...row,
        threadId: thread?.id ?? null,
        title: thread?.title ?? row.title,
      });
    }
  }
  return [...merged.values()].sort(
    (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens,
  );
}

const THREAD_PAGE_SIZE = 200;
const EVENT_PAGE_SIZE = 100;
/** Reuse the bb thread list this long, so one usage request lists it once. */
const THREAD_LIST_TTL_MS = 10_000;
/** History reads in flight at once. */
const IDENTITY_READ_CONCURRENCY = 8;
const IDENTITY_CACHE_VERSION = 1;
/** The only events that name a provider session. */
const IDENTITY_EVENT_TYPES = ["thread/identity", "turn/started"] as const;

/** Every live bb thread, archived and hidden included, briefly cached. */
export class ThreadList {
  private cached: { fetchedAtMs: number; threads: Promise<Thread[]> } | null = null;

  constructor(private readonly bb: BbPluginApi) {}

  all(): Promise<Thread[]> {
    const cached = this.cached;
    if (cached && Date.now() - cached.fetchedAtMs < THREAD_LIST_TTL_MS) return cached.threads;
    const entry = { fetchedAtMs: Date.now(), threads: this.fetch() };
    this.cached = entry;
    entry.threads.catch(() => {
      if (this.cached === entry) this.cached = null;
    });
    return entry.threads;
  }

  private async fetch(): Promise<Thread[]> {
    const threads: Thread[] = [];
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += THREAD_PAGE_SIZE) {
        const page = await this.bb.sdk.threads.list({
          includeHidden: true, archived, limit: THREAD_PAGE_SIZE, offset,
        });
        threads.push(...page.filter((thread) => thread.deletedAt === null));
        if (page.length < THREAD_PAGE_SIZE) break;
      }
    }
    return threads;
  }
}

interface IdentityState {
  /** Last event already read. */
  afterSeq: number;
  /** Thread `updatedAt` when its events were last read; -1 before any read. */
  updatedAt: number;
  sessionIds: Set<string>;
}

export interface ThreadResolverOptions {
  /** Where provider session identities are kept between bb restarts. */
  cachePath?: string;
  log?: (message: string) => void;
}

/**
 * Resolve exact provider session identities, never infer a thread from its
 * cwd. Identities are read once per thread and then only for new events, and
 * survive restarts on disk, so the Threads breakdown stays fast.
 */
export class ThreadResolver {
  private identities = new Map<string, IdentityState>();
  private loading: Promise<void> | null = null;
  private dirty = false;
  private syncing: Promise<Thread[]> | null = null;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly threads: ThreadList,
    private readonly options: ThreadResolverOptions = {},
  ) {}

  async resolve(rows: readonly ThreadTotals[]): Promise<ThreadTotals[]> {
    if (!rows.some((row) => row.sessionId)) return [...rows];
    const threads = await this.sync();

    const catalog = new Map<string, { id: string; title: string } | null>();
    for (const thread of threads) {
      for (const sessionId of this.identities.get(thread.id)?.sessionIds ?? []) {
        const key = `${PROVIDERS[thread.providerId]}\0${sessionId}`;
        const existing = catalog.get(key);
        // A shared provider session cannot safely be assigned to either thread.
        catalog.set(key, existing === null || (existing && existing.id !== thread.id)
          ? null
          : { id: thread.id, title: thread.title || thread.titleFallback || thread.id });
      }
    }
    return applyThreadCatalog(rows, catalog);
  }

  /** Read new identities in the background so the Threads view opens warm. */
  warm(): void {
    this.sync().catch((error) => {
      this.options.log?.(`thread identity warm-up failed: ${String(error)}`);
    });
  }

  async flush(): Promise<void> {
    const cachePath = this.options.cachePath;
    if (!this.dirty || !cachePath) return;
    this.dirty = false;
    const threads: Record<string, { afterSeq: number; updatedAt: number; sessionIds: string[] }> = {};
    for (const [id, state] of this.identities) {
      threads[id] = { afterSeq: state.afterSeq, updatedAt: state.updatedAt, sessionIds: [...state.sessionIds] };
    }
    try {
      await NodeFSP.mkdir(NodePath.dirname(cachePath), { recursive: true });
      await NodeFSP.writeFile(cachePath, JSON.stringify({ version: IDENTITY_CACHE_VERSION, threads }));
    } catch (error) {
      this.dirty = true;
      this.options.log?.(`could not persist thread identities: ${String(error)}`);
    }
  }

  /** One identity refresh at a time; concurrent callers share it. */
  private sync(): Promise<Thread[]> {
    this.syncing ??= this.syncNow().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async syncNow(): Promise<Thread[]> {
    this.loading ??= this.load();
    await this.loading;
    const threads = (await this.threads.all()).filter((thread) => PROVIDERS[thread.providerId]);

    const live = new Set(threads.map((thread) => thread.id));
    for (const id of this.identities.keys()) {
      if (live.has(id)) continue;
      this.identities.delete(id);
      this.dirty = true;
    }

    let next = 0;
    const worker = async () => {
      while (next < threads.length) await this.readIdentities(threads[next++]);
    };
    await Promise.all(
      Array.from({ length: Math.min(IDENTITY_READ_CONCURRENCY, threads.length) }, worker),
    );
    await this.flush();
    return threads;
  }

  /** Read a thread's identity events added since the last read, if any. */
  private async readIdentities(thread: Thread): Promise<void> {
    let state = this.identities.get(thread.id);
    if (!state) {
      state = { afterSeq: 0, updatedAt: -1, sessionIds: new Set() };
      this.identities.set(thread.id, state);
    }
    if (state.updatedAt === thread.updatedAt && thread.status !== "active") return;
    try {
      for (;;) {
        const page = await this.bb.sdk.threads.events.list({
          threadId: thread.id,
          afterSeq: String(state.afterSeq),
          limit: String(EVENT_PAGE_SIZE),
          types: IDENTITY_EVENT_TYPES,
        });
        const previousSeq = state.afterSeq;
        for (const event of page) {
          if (event.type === "thread/identity" || event.type === "turn/started") {
            if (event.data.providerThreadId) state.sessionIds.add(event.data.providerThreadId);
          }
          state.afterSeq = Math.max(state.afterSeq, event.seq);
        }
        if (page.length < EVENT_PAGE_SIZE || state.afterSeq === previousSeq) break;
      }
      if (state.updatedAt !== thread.updatedAt) this.dirty = true;
      state.updatedAt = thread.updatedAt;
    } catch (error) {
      // Keep known identities and retry unread events next time.
      this.options.log?.(`thread identity lookup failed for ${thread.id}: ${String(error)}`);
    }
  }

  private async load(): Promise<void> {
    if (!this.options.cachePath) return;
    let document: { version?: unknown; threads?: Record<string, unknown> };
    try {
      document = JSON.parse(await NodeFSP.readFile(this.options.cachePath, "utf8"));
    } catch {
      return; // No cache yet: identities are read from thread events.
    }
    if (document.version !== IDENTITY_CACHE_VERSION) return;
    for (const [id, raw] of Object.entries(document.threads ?? {})) {
      const entry = raw as Partial<{ afterSeq: unknown; updatedAt: unknown; sessionIds: unknown }>;
      if (
        typeof entry?.afterSeq !== "number" ||
        typeof entry.updatedAt !== "number" ||
        !Array.isArray(entry.sessionIds) ||
        !entry.sessionIds.every((value) => typeof value === "string")
      ) {
        continue;
      }
      this.identities.set(id, {
        afterSeq: entry.afterSeq,
        updatedAt: entry.updatedAt,
        sessionIds: new Set(entry.sessionIds as string[]),
      });
    }
  }
}
