import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { makeWindow } from "./format";
import { LITELLM_RATES_URL } from "./pricing";
import { reportSources, UsageScanner, type ScanOptions } from "./scan";
import { pruneScanCache, type ScanCache } from "./scan-cache";
import { summarizeScan } from "./summary";

/** The scanner's covering scan, summarized for the requested window. */
async function readSummary(scanner: UsageScanner, input: ScanOptions) {
  const merged = summarizeScan(await scanner.readScan(input), input);
  return { merged, stats: merged.cache };
}

test("session costs stay separate within a project and survive cached window slices", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-threads-test-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "test-model": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
  }));
  const now = new Date("2026-10-26T12:00:00Z");
  const transcriptDir = path.join(home, ".claude", "projects", "test");
  await mkdir(transcriptDir, { recursive: true });
  for (const [id, sessionId, costUSD, timestamp] of [
    ["a", "expensive", 5, "2026-10-25T12:00:00Z"],
    ["b", "cheap", 1, now.toISOString()],
    ["c", "expensive", 3, now.toISOString()],
  ] as const) {
    await appendFile(path.join(transcriptDir, "test.jsonl"), JSON.stringify({
      type: "assistant", timestamp, sessionId, costUSD, cwd: "/work/project",
      message: { id, model: "test-model", usage: { input_tokens: 10, output_tokens: 2 } },
    }) + "\n");
  }
  await appendFile(path.join(transcriptDir, "test.jsonl"), [
    { type: "custom-title", sessionId: "expensive", customTitle: "Long running task" },
    { type: "ai-title", sessionId: "expensive", aiTitle: "Automatic title" },
    { type: "ai-title", sessionId: "cheap", aiTitle: "Quick task" },
  ].map((meta) => JSON.stringify(meta)).join("\n") + "\n");
  const dataDir = path.join(home, "cache");
  const input = { ...makeWindow(7, now, "UTC"), cursor: { enabled: false } };
  const scanner = new UsageScanner({ dataDir });
  const first = await readSummary(scanner, input);
  assert.deepEqual(first.merged.threads.map((r) => [r.sessionId, r.costUsd]), [["expensive", 8], ["cheap", 1]]);
  assert.deepEqual(first.merged.threads.map((r) => r.title), ["Long running task", "Quick task"]);
  assert.equal(first.merged.projects.length, 1);
  assert.equal(first.merged.projects[0].costUsd, 9);
  await scanner.flush();
  const restarted = new UsageScanner({ dataDir });
  const cached = await readSummary(restarted, input);
  assert.deepEqual(cached.merged.threads, first.merged.threads);
  assert.equal(cached.stats.filesParsed, 0);
  const day = await readSummary(restarted, { ...input, sinceDay: "2026-10-26" });
  assert.deepEqual(day.merged.threads.map((r) => [r.sessionId, r.costUsd]), [["expensive", 3], ["cheap", 1]]);
  assert.equal(day.merged.costUsd, 4);
  assert.equal(day.merged.threads[0].costShare, 0.75);
  await restarted.flush();
});

test("pruning retains live/restored transcripts but removes deleted and expired files", () => {
  const entry = (mtimeMs: number, ctimeMs: number) => ({
    size: 1, mtimeMs, ctimeMs, provider: "codex" as const, records: [],
  });
  const cache: ScanCache = new Map([
    ["/sessions/live", entry(1, 1)],
    ["/offline/restored", entry(1, 200)],
    ["/offline/expired", entry(1, 1)],
    ["/sessions/deleted", entry(200, 200)],
  ]);
  assert.equal(pruneScanCache(cache, {
    livePaths: new Set(["/sessions/live"]),
    walkedRoots: ["/sessions"],
    retentionCutoffMs: 100,
  }), 2);
  assert.deepEqual([...cache.keys()], ["/sessions/live", "/offline/restored"]);
});

test("local changes retain file caches and reuse Cursor until its own cache expires", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-scan-test-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const dataDir = path.join(home, "cache");
  const transcriptDir = path.join(home, ".claude", "projects", "test");
  await mkdir(transcriptDir, { recursive: true });
  const databasePath = path.join(home, "cursor.sqlite");
  const database = new DatabaseSync(databasePath);
  const payload = Buffer.from(JSON.stringify({ sub: "test|user", exp: now / 1000 + 86400 })).toString("base64url");
  database.exec("CREATE TABLE ItemTable (key TEXT, value TEXT)");
  database.prepare("INSERT INTO ItemTable VALUES (?, ?)").run("cursorAuth/accessToken", `header.${payload}.signature`);
  database.close();

  let cursorFetches = 0;
  let cursorFails = false;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    if (String(url) === LITELLM_RATES_URL) {
      return Response.json({ "test-model": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 } });
    }
    assert.equal(String(url), "https://cursor.com/api/dashboard/get-filtered-usage-events");
    cursorFetches++;
    if (cursorFails) return new Response(null, { status: 503 });
    return Response.json({
      totalUsageEventsCount: 1,
      usageEventsDisplay: [{ id: "cursor-event", timestamp: now, model: "test-model", chargedCents: 100, tokenUsage: { inputTokens: 10, outputTokens: 2 } }],
    });
  });

  let rowId = 0;
  const addUsage = async (file: string) => appendFile(file, JSON.stringify({
    type: "assistant", timestamp: new Date(now).toISOString(), sessionId: "test-session", costUSD: 2,
    message: { id: String(++rowId), model: "test-model", usage: { input_tokens: 10, output_tokens: 2 } },
  }) + "\n");
  const restored = path.join(transcriptDir, "restored.jsonl");
  const active = path.join(transcriptDir, "active.jsonl");
  await addUsage(restored);
  await addUsage(active);
  const old = new Date(now - 120 * 86400_000);
  await utimes(restored, old, old);

  const input = { ...makeWindow(30, new Date(now), "UTC"), cursor: { enabled: true, databasePath } };
  let scanner = new UsageScanner({ dataDir });
  const first = await readSummary(scanner, input);
  assert.equal(first.stats.filesParsed, 2);
  assert.equal(first.merged.costUsd, 5);
  assert.equal(cursorFetches, 1);
  const originalCursor = first.merged.providers.find((row) => row.provider === "cursor");

  now += 16_000;
  await addUsage(active);
  const changed = await readSummary(scanner, input);
  assert.equal(changed.stats.filesParsed, 1);
  assert.equal(changed.stats.fileHits, 1);
  assert.equal(changed.merged.costUsd, 7);
  assert.equal(cursorFetches, 1);
  assert.equal(changed.merged.providers.find((row) => row.provider === "cursor")?.totalTokens, originalCursor?.totalTokens);
  assert.equal(changed.merged.providers.find((row) => row.provider === "cursor")?.costUsd, 1);

  // A process restart must retain both the restored file and Cursor's fetch time.
  now += 16_000;
  await addUsage(active);
  // bb flushes caches when it disposes the plugin.
  await scanner.flush();
  scanner = new UsageScanner({ dataDir });
  const restarted = await readSummary(scanner, input);
  assert.equal(restarted.stats.filesParsed, 1);
  assert.equal(restarted.stats.fileHits, 1);
  assert.equal(restarted.merged.costUsd, 9);
  assert.equal(cursorFetches, 1);

  const forced = await readSummary(scanner, { ...input, force: true });
  assert.equal(forced.stats.filesParsed, 2);
  assert.equal(forced.merged.costUsd, 9);
  assert.equal(cursorFetches, 2);

  // Local scans must not slide Cursor's 15-minute fetch TTL forward.
  now += 15 * 60_000;
  const expired = await readSummary(scanner, input);
  assert.equal(expired.stats.filesParsed, 0);
  assert.equal(cursorFetches, 3);
  assert.equal(expired.merged.costUsd, 9);

  await readSummary(scanner, { ...input, timeZone: "Europe/London" });
  assert.equal(cursorFetches, 4);
  await readSummary(scanner, input);
  assert.equal(cursorFetches, 5);
  await readSummary(scanner, { ...input, sinceDay: makeWindow(91, new Date(now), "UTC").sinceDay });
  assert.equal(cursorFetches, 6);

  const disabled = await readSummary(scanner, { ...input, cursor: { enabled: false } });
  assert.equal(disabled.merged.providers.find((row) => row.provider === "cursor")?.costUsd, 0);
  assert.equal(cursorFetches, 6);

  cursorFails = true;
  const failed = await readSummary(scanner, input);
  assert.equal(failed.merged.sources.find((source) => source.provider === "cursor")?.status, "failed");
  cursorFails = false;
  const recovered = await readSummary(scanner, input);
  assert.equal(cursorFetches, 8);
  assert.equal(recovered.merged.costUsd, 9);
  await scanner.flush();
});

test("OpenCode v1 and v2 rows dedupe by message id and pick up new writes", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-opencode-test-"));
  const xdg = process.env.XDG_DATA_HOME;
  delete process.env.XDG_DATA_HOME;
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (xdg !== undefined) process.env.XDG_DATA_HOME = xdg;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "test-model": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
  }));

  const dataDir = path.join(home, ".local", "share", "opencode");
  await mkdir(dataDir, { recursive: true });
  const database = new DatabaseSync(path.join(dataDir, "opencode.db"));
  database.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
  `);
  // An absolute cwd on whichever platform runs the test.
  const appDir = path.join(home, "app");
  for (const table of ["session", "session_v2"]) {
    database.prepare(`INSERT INTO ${table} VALUES ('ses_1', ?)`).run(appDir);
  }
  const v1 = (id: string, data: object) =>
    database.prepare("INSERT INTO message VALUES (?, 'ses_1', ?, ?)").run(id, now, JSON.stringify({ role: "assistant", ...data }));
  const v2 = (id: string, data: object) =>
    database.prepare("INSERT INTO session_message VALUES (?, 'ses_1', 'assistant', ?, ?)").run(id, now, JSON.stringify(data));
  const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 0 } };
  // Mirrored in both layouts: counted once.
  v1("msg_a", { modelID: "test-model", cost: 1.5, tokens });
  v2("msg_a", { model: { id: "test-model" }, cost: 1.5, tokens });
  // v2 only, zero reported cost: priced from model rates (10 * 0.01 + 5 * 0.02).
  v2("msg_b", { model: { id: "test-model" }, cost: 0, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } });
  // No tokens: ignored.
  v1("msg_c", { modelID: "test-model", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });

  const scanner = new UsageScanner({ dataDir: path.join(home, "cache") });
  const input = { ...makeWindow(30, new Date(now), "UTC"), cursor: { enabled: false } };
  const first = await readSummary(scanner, input);
  const opencode = first.merged.providers.find((row) => row.provider === "opencode");
  assert.equal(opencode?.records, 2);
  assert.ok(Math.abs((opencode?.costUsd ?? 0) - 1.7) < 1e-9);
  assert.equal(first.merged.projects.find((row) => row.projectPath === appDir)?.records, 2);
  assert.equal(first.merged.reasoningTokens, 2);
  assert.equal(first.merged.sources.find((source) => source.provider === "opencode")?.status, "ok");

  // A new write changes the db fingerprint, so the next walk re-reads it.
  v2("msg_d", { model: { id: "test-model" }, cost: 1, tokens });
  database.close();
  const forced = await readSummary(scanner, { ...input, force: true });
  assert.equal(forced.merged.providers.find((row) => row.provider === "opencode")?.records, 3);
  await scanner.flush();
});

test("Devin sessions dedupe compacted copies, normalize models, and keep titles", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-devin-test-"));
  // Windows reads Devin from %APPDATA% first; keep the real one out of the test.
  const appData = process.env.APPDATA;
  delete process.env.APPDATA;
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (appData !== undefined) process.env.APPDATA = appData;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "claude-opus-5-5": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
    "gpt-5.5": {
      input_cost_per_token: 0.001, output_cost_per_token: 0.002, cache_read_input_token_cost: 0.0001,
      input_cost_per_token_priority: 0.002, output_cost_per_token_priority: 0.004, cache_read_input_token_cost_priority: 0.0002,
    },
  }));

  const dataDir = path.join(home, ".local", "share", "devin", "cli");
  await mkdir(dataDir, { recursive: true });
  const database = new DatabaseSync(path.join(dataDir, "sessions.db"));
  database.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, title TEXT);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, chat_message TEXT, created_at INTEGER);
  `);
  const appDir = path.join(home, "app");
  database.prepare("INSERT INTO sessions VALUES ('quiet-otter', ?, 'Fix the flaky test')").run(appDir);
  const seconds = Math.floor(now / 1000);
  const node = (message: object, createdAt = seconds) =>
    database.prepare("INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES ('quiet-otter', ?, ?)")
      .run(JSON.stringify(message), createdAt);
  const assistant = (requestId: string, model: string, metrics: object) => ({
    role: "assistant",
    message_id: `msg-${requestId}`,
    metadata: { request_id: requestId, generation_model: model, created_at: new Date(now).toISOString(), metrics },
  });
  node({ role: "user", content: "hi" });
  // 10 * 0.01 + 5 * 0.02
  node(assistant("req-a", "claude-opus-5-5-high", { input_tokens: 10, output_tokens: 5, cache_read_tokens: null }));
  // A compaction copy of the same request is not billed twice.
  node(assistant("req-a", "claude-opus-5-5-high", { input_tokens: 10, output_tokens: 5 }), seconds + 60);
  // Priority tier: 100 * 0.002 + 1000 * 0.0002 + 10 * 0.004
  node(assistant("req-b", "gpt-5-5-xhigh-priority", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 1000 }));
  // 100 * 0.001 + 1000 * 0.0001 + 10 * 0.002
  node(assistant("req-d", "gpt-5-5-high", { input_tokens: 100, output_tokens: 10, cache_read_tokens: 1000 }));
  node(assistant("req-c", "swe-2-medium", { input_tokens: 0, output_tokens: 0 }));
  database.close();

  const scanner = new UsageScanner({ dataDir: path.join(home, "cache") });
  const input = { ...makeWindow(30, new Date(now), "UTC"), cursor: { enabled: false } };
  const { merged } = await readSummary(scanner, input);
  const devin = merged.providers.find((row) => row.provider === "devin");
  assert.equal(devin?.records, 3);
  assert.ok(Math.abs((devin?.costUsd ?? 0) - 0.86) < 1e-9);
  assert.deepEqual(
    merged.models.filter((row) => row.provider === "devin").map((row) => row.model).sort(),
    ["claude-opus-5-5", "gpt-5.5", "gpt-5.5-priority"],
  );
  assert.deepEqual(
    merged.threads.filter((row) => row.provider === "devin").map((row) => [row.sessionId, row.title, row.projectPath]),
    [["quiet-otter", "Fix the flaky test", appDir]],
  );
  assert.equal(merged.sources.find((source) => source.provider === "devin")?.status, "ok");
  await scanner.flush();
});

test("disabled providers are not read and change the cached base", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-providers-test-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "test-model": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
  }));
  const now = new Date();
  const transcriptDir = path.join(home, ".claude", "projects", "test");
  await mkdir(transcriptDir, { recursive: true });
  await appendFile(path.join(transcriptDir, "test.jsonl"), JSON.stringify({
    type: "assistant", timestamp: now.toISOString(), sessionId: "s", costUSD: 2,
    message: { id: "a", model: "test-model", usage: { input_tokens: 10, output_tokens: 2 } },
  }) + "\n");

  const scanner = new UsageScanner({ dataDir: path.join(home, "cache") });
  const window = { ...makeWindow(7, now, "UTC"), cursor: { enabled: false } };
  const off = await readSummary(scanner, { ...window, providers: ["codex"] });
  assert.equal(off.merged.costUsd, 0);
  assert.equal(off.stats.filesParsed, 0);
  const on = await readSummary(scanner, { ...window, providers: ["codex", "claude"] });
  assert.equal(on.merged.costUsd, 2);
  assert.equal(on.stats.summaryHit, false);
  await scanner.flush();
});

test("Claude scans only the configured directories", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-claude-dirs-test-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "test-model": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
  }));
  const now = new Date();
  const write = async (dir: string, id: string, costUSD: number) => {
    const projects = path.join(home, dir, "projects", "test");
    await mkdir(projects, { recursive: true });
    await appendFile(path.join(projects, `${id}.jsonl`), JSON.stringify({
      type: "assistant", timestamp: now.toISOString(), sessionId: id, costUSD,
      message: { id, model: "test-model", usage: { input_tokens: 10, output_tokens: 2 } },
    }) + "\n");
  };
  await write(".claude", "main", 1);
  await write(".claude-work", "work", 2);
  await write(".claude.backup", "backup", 4);

  const scanner = new UsageScanner({ dataDir: path.join(home, "cache") });
  const window = { ...makeWindow(7, now, "UTC"), cursor: { enabled: false }, providers: ["claude" as const] };
  const defaults = await readSummary(scanner, window);
  assert.equal(defaults.merged.costUsd, 1);
  const both = await readSummary(scanner, { ...window, claudeDirs: ["~/.claude", "~/.claude-work"] });
  assert.equal(both.merged.costUsd, 3);
  assert.equal(both.stats.summaryHit, false);
  // A projects folder can be given directly too.
  const direct = await readSummary(scanner, { ...window, claudeDirs: [path.join(home, ".claude-work", "projects")] });
  assert.equal(direct.merged.costUsd, 2);
  await scanner.flush();
});

test("Claude fork copies count once under the original session, with 1-hour cache writes priced", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-claude-fork-test-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "test-model": {
      input_cost_per_token: 1,
      output_cost_per_token: 0,
      cache_creation_input_token_cost: 5,
      cache_creation_input_token_cost_above_1hr: 8,
    },
  }));
  const now = new Date();
  const projects = path.join(home, ".claude", "projects", "test");
  await mkdir(projects, { recursive: true });
  const line = (sessionId: string, id: string, usage: object, forkedFrom?: object) => JSON.stringify({
    type: "assistant", timestamp: now.toISOString(), sessionId, requestId: `req-${id}`, forkedFrom,
    message: { id, model: "test-model", usage: { input_tokens: 0, output_tokens: 0, ...usage } },
  }) + "\n";
  const oneHour = { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 } };
  const fiveMin = { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 10 } };
  const marker = { sessionId: "gone", messageUuid: "x" };
  await appendFile(path.join(projects, "a-fork.jsonl"),
    line("fork", "a", oneHour, marker) + line("fork", "b", fiveMin, marker) + line("fork", "c", { input_tokens: 1 }));
  await appendFile(path.join(projects, "b-parent.jsonl"), line("parent", "a", oneHour) + line("parent", "b", fiveMin));

  const dataDir = path.join(home, "cache");
  const window = { ...makeWindow(7, now, "UTC"), cursor: { enabled: false }, providers: ["claude" as const] };
  const first = await readSummary(new UsageScanner({ dataDir }), window);
  assert.equal(first.merged.costUsd, 131);
  assert.deepEqual(first.merged.threads.map((r) => [r.sessionId, r.costUsd]), [["parent", 130], ["fork", 1]]);
  assert.equal(first.merged.cacheCreationTokens, 20);

  const scanner = new UsageScanner({ dataDir });
  await readSummary(scanner, window);
  await scanner.flush();
  const cached = await readSummary(new UsageScanner({ dataDir }), window);
  assert.equal(cached.stats.filesParsed, 0);
  assert.deepEqual(cached.merged.threads, first.merged.threads);
});

test("Codex scans zstd rollouts and archived_sessions, skipping corrupt archives cleanly", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-codex-zst-test-"));
  const codexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (codexHome !== undefined) process.env.CODEX_HOME = codexHome;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    "test-model": { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
  }));

  const now = new Date("2026-12-19T12:00:00Z");
  let clock = now.getTime();
  t.mock.method(Date, "now", () => clock);
  const rollout = (sessionId: string, timestamp: string, inputTokens: number, outputTokens: number) =>
    [
      { timestamp, type: "session_meta", payload: { id: sessionId } },
      { timestamp, type: "turn_context", payload: { model: "test-model", cwd: path.join(home, "app") } },
      {
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: inputTokens,
              cached_input_tokens: 0,
              output_tokens: outputTokens,
            },
          },
        },
      },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";

  const sessionsDir = path.join(home, ".codex", "sessions", "2026", "10", "04");
  const archivedDir = path.join(home, ".codex", "archived_sessions");
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(archivedDir, { recursive: true });

  // Uncompressed active session ($0.14)
  await writeFile(
    path.join(sessionsDir, "rollout-active.jsonl"),
    rollout("active", "2026-12-18T12:00:00Z", 10, 2),
  );
  // Zstd-compressed older session in sessions/ ($0.28)
  await writeFile(
    path.join(sessionsDir, "rollout-older.jsonl.zst"),
    zstdCompressSync(Buffer.from(rollout("older", "2026-10-04T12:00:00Z", 20, 4))),
  );
  // Zstd-compressed session in archived_sessions/ ($0.42)
  await writeFile(
    path.join(archivedDir, "rollout-archived.jsonl.zst"),
    zstdCompressSync(Buffer.from(rollout("archived", "2026-10-15T12:00:00Z", 30, 6))),
  );
  // Corrupt archive must be skipped without aborting the scan.
  await writeFile(
    path.join(archivedDir, "rollout-corrupt.jsonl.zst"),
    Buffer.from("not a zstd frame"),
  );

  const detected = await reportSources({ claudeDirs: [], cursor: null });
  assert.deepEqual(detected.detected.codex, [
    path.join("~", ".codex", "sessions"),
    path.join("~", ".codex", "archived_sessions"),
  ]);

  const dataDir = path.join(home, "cache");
  const window = { ...makeWindow(90, now, "UTC"), cursor: { enabled: false }, providers: ["codex" as const] };
  const scanner = new UsageScanner({ dataDir });
  const first = await readSummary(scanner, window);
  assert.ok(Math.abs(first.merged.costUsd - 0.84) < 1e-9);
  assert.deepEqual(
    first.merged.threads.map((row) => row.sessionId).sort(),
    ["active", "archived", "older"],
  );
  const codexSource = first.merged.sources.find((source) => source.provider === "codex");
  assert.equal(codexSource?.status, "partial");
  assert.equal(codexSource?.scannedFiles, 3);
  assert.equal(codexSource?.skippedFiles, 1);

  await scanner.flush();
  // Remove corrupt file and expire the hot base TTL so the restarted scanner
  // walks disk again and reuses the persisted parse cache for all 3 valid files.
  await rm(path.join(archivedDir, "rollout-corrupt.jsonl.zst"));
  clock += 16_000;
  const restarted = new UsageScanner({ dataDir });
  const cached = await readSummary(restarted, window);
  assert.equal(cached.stats.summaryHit, false);
  assert.equal(cached.stats.filesParsed, 0);
  assert.equal(cached.stats.fileHits, 3);
  assert.equal(cached.merged.sources.find((source) => source.provider === "codex")?.status, "ok");
  assert.ok(Math.abs(cached.merged.costUsd - 0.84) < 1e-9);
  await restarted.flush();
});
