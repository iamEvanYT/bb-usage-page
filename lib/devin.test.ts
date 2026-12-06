import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { decodeDevinSnapshot, encodeDevinSnapshot, readDevinRecords } from "./devin";

test("Devin reads only new rows, keeps compaction dedupe across reads, and rereads after deletes", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "usage-devin-incremental-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sessions.db");
  const database = new DatabaseSync(file);
  database.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, title TEXT);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, chat_message TEXT, created_at INTEGER);
    INSERT INTO sessions VALUES ('s1', '/app', 'Title');
  `);
  const seconds = Math.floor(Date.now() / 1000);
  const insert = (requestId: string, input: number) =>
    database
      .prepare("INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES ('s1', ?, ?)")
      .run(JSON.stringify({
        role: "assistant",
        metadata: { request_id: requestId, generation_model: "gpt-5-5", metrics: { input_tokens: input } },
      }), seconds);
  const since = Date.now() - 86_400_000;
  const tokens = (records: readonly { totals: { uncachedInputTokens: number } }[]) =>
    records.map((record) => record.totals.uncachedInputTokens);

  insert("a", 1);
  const first = await readDevinRecords(file, since);
  assert.ok(first.ok);
  assert.deepEqual(tokens(first.records), [1]);

  // A compaction copy of "a" stays out; only the new request is added.
  insert("a", 99);
  insert("b", 2);
  const second = await readDevinRecords(file, since, first.snapshot);
  assert.ok(second.ok);
  assert.deepEqual(tokens(second.records), [1, 2]);

  // A renamed session updates rows that were already read, and the snapshot
  // survives a restart as JSON.
  database.exec("UPDATE sessions SET title = 'Renamed'");
  const restored = decodeDevinSnapshot(JSON.parse(JSON.stringify(encodeDevinSnapshot(second.snapshot))));
  assert.ok(restored);
  const third = await readDevinRecords(file, since, restored);
  assert.ok(third.ok);
  assert.deepEqual(tokens(third.records), [1, 2]);
  assert.deepEqual(third.records.map((record) => record.sessionTitle), ["Renamed", "Renamed"]);
  assert.equal(third.snapshot.lastRowId, second.snapshot.lastRowId);

  // Deleting an already-read row forces a full reread.
  database.exec("DELETE FROM message_nodes WHERE row_id = 1");
  insert("c", 3);
  const fourth = await readDevinRecords(file, since, third.snapshot);
  assert.ok(fourth.ok);
  // With the original "a" gone, its compaction copy is the oldest billed row.
  assert.deepEqual(tokens(fourth.records), [99, 2, 3]);
  database.close();
});
