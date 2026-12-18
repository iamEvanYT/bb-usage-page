import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  antigravityModelName,
  readAntigravityConversation,
  selectAntigravityProjectPath,
  workspaceUriToPath,
} from "./antigravity";
import { makeWindow } from "./format";
import { decodeProtobuf } from "./protobuf";
import { reportSources, UsageScanner } from "./scan";
import { summarizeScan } from "./summary";
import { ThreadList, ThreadResolver } from "./threads";

/** Minimal protobuf wire encoder for test fixtures. */
function varint(value: number | bigint): number[] {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) byte |= 0x80;
    out.push(byte);
  } while (n !== 0n);
  return out;
}

function fieldVarint(fieldNumber: number, value: number | bigint): Uint8Array {
  return Uint8Array.from([...varint((fieldNumber << 3) | 0), ...varint(value)]);
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.from([
    ...varint((fieldNumber << 3) | 2),
    ...varint(payload.length),
    ...payload,
  ]);
}

function fieldString(fieldNumber: number, value: string): Uint8Array {
  return fieldBytes(fieldNumber, Buffer.from(value, "utf8"));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeTimestamp(ms: number): Uint8Array {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return concat(fieldVarint(1, seconds), fieldVarint(2, nanos));
}

function encodeUsageStats(input: {
  uncachedInput: number;
  output: number;
  cacheRead?: number;
  reasoning?: number;
  responseId?: string;
}): Uint8Array {
  return concat(
    fieldVarint(2, input.uncachedInput),
    fieldVarint(3, input.output),
    ...(input.cacheRead ? [fieldVarint(5, input.cacheRead)] : []),
    ...(input.reasoning ? [fieldVarint(9, input.reasoning)] : []),
    ...(input.responseId ? [fieldString(11, input.responseId)] : []),
  );
}

function encodeGenMetadata(input: {
  model: string;
  stepIndices: number[];
  aggregate: Parameters<typeof encodeUsageStats>[0];
  attempts?: Parameters<typeof encodeUsageStats>[0][];
  requestId?: string;
}): Uint8Array {
  const attempts = (input.attempts ?? []).map((attempt) =>
    fieldBytes(17, fieldBytes(2, encodeUsageStats(attempt))),
  );
  const mapEntries = input.requestId
    ? [fieldBytes(20, concat(fieldString(1, "request_id"), fieldString(2, input.requestId)))]
    : [];
  const inner = concat(
    fieldBytes(4, encodeUsageStats(input.aggregate)),
    ...attempts,
    fieldString(19, input.model),
    ...mapEntries,
  );
  const packedSteps = Uint8Array.from(input.stepIndices.flatMap((idx) => varint(idx)));
  return concat(fieldBytes(1, inner), fieldBytes(2, packedSteps));
}

function createConversationDb(
  filePath: string,
  options: {
    cascadeId: string;
    workspaceUris: string[];
    createdAtMs: number;
    steps: { idx: number; timestampMs: number }[];
    gens: { idx: number; data: Uint8Array }[];
    wal?: boolean;
  },
): DatabaseSync {
  const db = new DatabaseSync(filePath);
  if (options.wal) db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  const traj = concat(
    ...options.workspaceUris.map((uri) => fieldBytes(1, fieldString(1, uri))),
    fieldBytes(2, encodeTimestamp(options.createdAtMs)),
    fieldString(6, options.cascadeId),
    ...options.workspaceUris.map((uri) => fieldString(7, uri)),
  );
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(traj);
  const addStep = db.prepare("INSERT INTO steps VALUES (?, 15, ?)");
  for (const step of options.steps) {
    addStep.run(step.idx, fieldBytes(7, encodeTimestamp(step.timestampMs)));
  }
  const addGen = db.prepare("INSERT INTO gen_metadata VALUES (?, ?)");
  for (const gen of options.gens) {
    addGen.run(gen.idx, gen.data);
  }
  return db;
}

function createSummariesDb(
  filePath: string,
  rows: { id: string; title: string; preview: string; workspaceUris: string[] }[],
): DatabaseSync {
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]'
    );
  `);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)");
  for (const row of rows) {
    insert.run(row.id, row.title, row.preview, JSON.stringify(row.workspaceUris));
  }
  return db;
}

test("antigravityModelName strips effort and thinking suffixes without breaking extended-thinking", () => {
  assert.equal(antigravityModelName("gemini-4-neon-high"), "gemini-4-neon");
  assert.equal(antigravityModelName("gemini-4-carbon-medium"), "gemini-4-carbon");
  assert.equal(antigravityModelName("gemini-4-hydrogen-xhigh"), "gemini-4-hydrogen");
  assert.equal(antigravityModelName("claude-opus-4-6-thinking"), "claude-opus-4-6");
  assert.equal(antigravityModelName("claude-sonnet-4-6-thinking-high"), "claude-sonnet-4-6");
  assert.equal(antigravityModelName("gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(
    antigravityModelName("gemini-3.8-live-extended-thinking"),
    "gemini-3.8-live-extended-thinking",
  );
});

test("workspaceUriToPath and selectAntigravityProjectPath handle POSIX and Windows URIs", () => {
  const home = os.homedir();
  const threadStorage = pathToFileURL(path.join(home, ".bb", "thread-storage", "thr_abc")).href;
  const repo = pathToFileURL(path.join(home, "Developer", "my-repo")).href;
  assert.equal(
    selectAntigravityProjectPath([threadStorage, repo]),
    path.join(home, "Developer", "my-repo"),
  );
  assert.equal(
    selectAntigravityProjectPath([threadStorage]),
    path.join(home, ".bb", "thread-storage", "thr_abc"),
  );

  // Windows drive URIs, VS Code/Electron percent-encoded colons, spaces, localhost, and UNC shares.
  assert.equal(workspaceUriToPath("file:///C:/Users/me/app/"), "C:\\Users\\me\\app");
  assert.equal(workspaceUriToPath("file:///c%3A/Users/me/My%20App/"), "C:\\Users\\me\\My App");
  assert.equal(workspaceUriToPath("file://localhost/d%3A/work/repo"), "D:\\work\\repo");
  assert.equal(workspaceUriToPath("file://fileserver/share/my%20repo/"), "\\\\fileserver\\share\\my repo");
  assert.equal(workspaceUriToPath("file:///c%3A/"), "C:\\");
  assert.equal(workspaceUriToPath("C:\\Users\\me\\app\\"), "C:\\Users\\me\\app");
  assert.equal(workspaceUriToPath("not-a-path"), "");

  // Windows bb thread-storage URIs are skipped regardless of casing.
  assert.equal(
    selectAntigravityProjectPath([
      "file:///c%3A/Users/Me/.BB/Thread-Storage/thr_win",
      "file:///c%3A/Users/Me/dev/project",
    ]),
    "C:\\Users\\Me\\dev\\project",
  );
});

test("decodeProtobuf stops cleanly on truncated blobs", () => {
  const partial = Uint8Array.from([0x0a, 0x20, 0x41, 0x42]); // length 32, only 2 bytes present
  assert.deepEqual(decodeProtobuf(partial), []);
});

test("Antigravity App and CLI scans price per attempt, read titles, track WAL writes, and dedupe forks", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "usage-antigravity-test-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  syncBuiltinESMExports();
  let now = Date.parse("2026-12-18T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      "gemini/gemini-4-neon": {
        input_cost_per_token: 0.001,
        output_cost_per_token: 0.005,
        cache_read_input_token_cost: 0.0001,
        input_cost_per_token_above_100k_tokens: 0.01,
      },
      "gmi/google/gemini-4-neon": {
        input_cost_per_token: 0.0005,
        output_cost_per_token: 0.0025,
      },
      "gemini-3.8-flash": {
        input_cost_per_token: 0.0002,
        output_cost_per_token: 0.001,
        cache_read_input_token_cost: 0.00002,
      },
    }),
  );

  const appDir = path.join(home, ".gemini", "antigravity");
  const cliDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(appDir, "conversations"), { recursive: true });
  await mkdir(path.join(cliDir, "conversations"), { recursive: true });

  const projectApp = path.join(home, "work", "desktop-app");
  const projectCli = path.join(home, "work", "cli-repo");
  const threadStorage = path.join(home, ".bb", "thread-storage", "thr_antigravity");

  // 1. Antigravity App conversation with 2 retried attempts in one gen_metadata:
  //    each attempt has 60k prompt tokens (< 100k threshold), whereas their sum (120k)
  //    would cross the 100k long-context tier if not counted per attempt!
  const appDb = createConversationDb(path.join(appDir, "conversations", "conv-app.db"), {
    cascadeId: "conv-app",
    workspaceUris: [pathToFileURL(projectApp).href],
    createdAtMs: now - 10_000,
    steps: [{ idx: 1, timestampMs: now - 5_000 }],
    gens: [
      {
        idx: 0,
        data: encodeGenMetadata({
          model: "gemini-4-neon-high",
          stepIndices: [1],
          aggregate: { uncachedInput: 20_000, cacheRead: 100_000, output: 200, reasoning: 80, responseId: "resp-1" },
          attempts: [
            { uncachedInput: 10_000, cacheRead: 50_000, output: 100, reasoning: 40, responseId: "resp-1" },
            { uncachedInput: 10_000, cacheRead: 50_000, output: 100, reasoning: 40, responseId: "resp-2" },
          ],
        }),
      },
    ],
  });
  appDb.close();

  // App summary has empty `title` and uses `preview` as fallback.
  const appSummaries = createSummariesDb(path.join(appDir, "conversation_summaries.db"), [
    { id: "conv-app", title: "", preview: "Desktop refactor", workspaceUris: [pathToFileURL(projectApp).href] },
  ]);
  appSummaries.close();

  // 2. Antigravity CLI conversation (WAL mode, stays open for live-write test)
  //    with bb thread-storage listed first in workspace_uris.
  const cliDb = createConversationDb(path.join(cliDir, "conversations", "conv-cli.db"), {
    cascadeId: "conv-cli",
    workspaceUris: [pathToFileURL(threadStorage).href, pathToFileURL(projectCli).href],
    createdAtMs: now - 8_000,
    steps: [{ idx: 1, timestampMs: now - 2_000 }],
    gens: [
      {
        idx: 0,
        data: encodeGenMetadata({
          model: "gemini-3.8-flash",
          stepIndices: [1],
          aggregate: { uncachedInput: 1_000, cacheRead: 5_000, output: 100, reasoning: 30, responseId: "resp-cli-1" },
        }),
      },
    ],
    wal: true,
  });

  // 3. A forked/copied conversation sorting *before* conv-cli alphabetically,
  //    containing a duplicate `resp-cli-1` with a later timestamp (original wins).
  const forkDb = createConversationDb(path.join(cliDir, "conversations", "a-fork.db"), {
    cascadeId: "a-fork",
    workspaceUris: [pathToFileURL(projectCli).href],
    createdAtMs: now - 4_000,
    steps: [{ idx: 1, timestampMs: now - 1_000 }],
    gens: [
      {
        idx: 0,
        data: encodeGenMetadata({
          model: "gemini-3.8-flash",
          stepIndices: [1],
          aggregate: { uncachedInput: 1_000, cacheRead: 5_000, output: 100, reasoning: 30, responseId: "resp-cli-1" },
        }),
      },
    ],
  });
  forkDb.close();

  const cliSummaries = createSummariesDb(path.join(cliDir, "conversation_summaries.db"), [
    { id: "conv-cli", title: "CLI usage support", preview: "CLI usage support", workspaceUris: [] },
  ]);
  cliSummaries.close();

  // Source detection sees both App and CLI conversation folders.
  const detected = await reportSources({ claudeDirs: ["~/.claude"], cursor: null });
  assert.equal(detected.detected.antigravity.length, 2);

  const scanner = new UsageScanner({ dataDir: path.join(home, "cache") });
  const input = {
    ...makeWindow(30, new Date(now), "UTC"),
    cursor: { enabled: false },
    providers: ["antigravity" as const],
  };

  const first = summarizeScan(await scanner.readScan(input), input);
  const agy = first.providers.find((row) => row.provider === "antigravity");
  // App: 2 attempts * (10000*0.001 + 50000*0.0001 + 100*0.005) = 2 * (10 + 5 + 0.5) = 31.0
  // CLI: 1000*0.0002 + 5000*0.00002 + 100*0.001 = 0.2 + 0.1 + 0.1 = 0.4
  // Fork duplicate resp-cli-1 is deduplicated across sessions.
  assert.equal(agy?.records, 3);
  assert.ok(Math.abs((agy?.costUsd ?? 0) - 31.4) < 1e-9, `got ${agy?.costUsd}`);
  assert.equal(first.reasoningTokens, 110);
  assert.deepEqual(
    first.models.map((row) => row.model).sort(),
    ["gemini-3.8-flash", "gemini-4-neon"],
  );
  assert.deepEqual(
    first.threads.map((row) => [row.sessionId, row.title, row.projectPath]),
    [
      ["conv-app", "Desktop refactor", projectApp],
      ["conv-cli", "CLI usage support", projectCli],
    ],
  );
  assert.equal(first.sources.find((source) => source.provider === "antigravity")?.status, "ok");

  // Live WAL write adds a new turn to conv-cli without touching conv-app.
  now += 20_000;
  cliDb.prepare("INSERT INTO steps VALUES (2, 15, ?)").run(fieldBytes(7, encodeTimestamp(now)));
  cliDb.prepare("INSERT INTO gen_metadata VALUES (1, ?)").run(
    encodeGenMetadata({
      model: "gemini-3.8-flash",
      stepIndices: [2],
      aggregate: { uncachedInput: 2_000, output: 100, responseId: "resp-cli-2" },
    }),
  );

  const afterWal = summarizeScan(await scanner.readScan(input), input);
  assert.equal(afterWal.cache.filesParsed, 1);
  assert.equal(afterWal.cache.fileHits, 2);
  // + 2000*0.0002 + 100*0.001 = +0.5 -> 31.9
  assert.ok(Math.abs(afterWal.costUsd - 31.9) < 1e-9, `got ${afterWal.costUsd}`);

  // Renaming in conversation_summaries.db refreshes titles without re-parsing
  // any unchanged conversation .db files.
  now += 20_000;
  const renameDb = new DatabaseSync(path.join(cliDir, "conversation_summaries.db"));
  renameDb
    .prepare("UPDATE conversation_summaries SET title = 'Renamed CLI thread' WHERE conversation_id = 'conv-cli'")
    .run();
  renameDb.close();
  const renamed = summarizeScan(await scanner.readScan(input), input);
  assert.equal(renamed.cache.filesParsed, 0);
  assert.equal(renamed.cache.fileHits, 3);
  assert.equal(
    renamed.threads.find((row) => row.sessionId === "conv-cli")?.title,
    "Renamed CLI thread",
  );

  // Closing checkpoints the WAL cleanly; persist + restart hits the file cache.
  cliDb.close();
  now += 20_000;
  await scanner.readScan(input);
  await scanner.flush();
  const restarted = new UsageScanner({ dataDir: path.join(home, "cache") });
  const cached = summarizeScan(await restarted.readScan(input), input);
  assert.equal(cached.cache.filesParsed, 0);
  assert.ok(Math.abs(cached.costUsd - 31.9) < 1e-9);
  await restarted.flush();

  // Corrupt DB returns a structured failure rather than throwing.
  const corruptPath = path.join(cliDir, "conversations", "corrupt.db");
  await writeFile(corruptPath, "not a sqlite database");
  const bad = await readAntigravityConversation(corruptPath);
  assert.equal(bad.ok, false);
});

test("ThreadResolver matches acp-antigravity bb threads to Antigravity sessions", async () => {
  const bb = {
    sdk: {
      threads: {
        list: async ({ archived }: { archived: boolean }) =>
          archived
            ? []
            : [
                {
                  id: "thr_agy",
                  providerId: "acp-antigravity",
                  title: "Antigravity BB Thread",
                  deletedAt: null,
                  updatedAt: 1,
                  status: "idle",
                },
              ],
        events: {
          list: async () => [
            { seq: 1, type: "turn/started", data: { providerThreadId: "conv-uuid-1" } },
          ],
        },
      },
    },
  } as unknown as BbPluginApi;

  const resolver = new ThreadResolver(bb, new ThreadList(bb));
  const resolved = await resolver.resolve([
    {
      provider: "antigravity",
      sessionId: "conv-uuid-1",
      threadId: null,
      title: "Fallback title",
      projectPath: "/repo",
      costUsd: 5,
      totalTokens: 1000,
      records: 2,
      costShare: 1,
    },
  ]);
  assert.equal(resolved[0].threadId, "thr_agy");
  assert.equal(resolved[0].title, "Antigravity BB Thread");
});
