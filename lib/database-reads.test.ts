import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DatabaseReads } from "./database-reads";
import { statSqliteDatabase } from "./sqlite";

test("Devin progress survives a restart and a forced clear starts over", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "usage-database-reads-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sessions.db");
  const database = new DatabaseSync(file);
  database.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, title TEXT);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, chat_message TEXT, created_at INTEGER);
  `);
  const insert = (requestId: string) =>
    database
      .prepare("INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES ('s1', ?, ?)")
      .run(JSON.stringify({
        role: "assistant",
        metadata: { request_id: requestId, generation_model: "gpt-5-5", metrics: { input_tokens: 1 } },
      }), Math.floor(Date.now() / 1000));
  const since = Date.now() - 86_400_000;
  const snapshotPath = path.join(dir, "cache", "devin.json");
  const keys = async (reads: DatabaseReads) => {
    const result = await reads.read("devin", (await statSqliteDatabase(file))!, since);
    assert.ok(result.ok);
    return result.records.map((record) => record.dedupeKey);
  };

  insert("a");
  const first = new DatabaseReads(snapshotPath);
  assert.deepEqual(await keys(first), ["a"]);
  await first.persist();

  insert("b");
  const restarted = new DatabaseReads(snapshotPath);
  await restarted.load();
  assert.deepEqual(await keys(restarted), ["a", "b"]);

  await restarted.clear();
  await assert.rejects(access(snapshotPath));
  assert.deepEqual(await keys(restarted), ["a", "b"]);
  database.close();
});
