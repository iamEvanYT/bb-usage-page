import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { decodeDevinSnapshot, encodeDevinSnapshot, readDevinRecords } from "./devin";
import type { UsageRecord } from "./types";

const SINCE_MS = Date.now() - 86_400_000;

/** A minimal Devin `sessions.db` holding the given sessions. */
async function devinDatabase(t: TestContext, sessions: Record<string, string>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "usage-devin-"));
  const file = path.join(dir, "sessions.db");
  const database = new DatabaseSync(file);
  t.after(async () => {
    database.close();
    await rm(dir, { recursive: true, force: true });
  });
  database.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, title TEXT);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, chat_message TEXT, created_at INTEGER);
  `);
  const addSession = database.prepare("INSERT INTO sessions VALUES (?, '/app', ?)");
  for (const [id, title] of Object.entries(sessions)) addSession.run(id, title);

  const addMessage = database.prepare(
    "INSERT INTO message_nodes (session_id, chat_message, created_at) VALUES (?, ?, ?)",
  );
  /** Save an assistant message for `requestId` with `input` uncached input tokens. */
  const insert = (sessionId: string, requestId: string, input: number) =>
    addMessage.run(
      sessionId,
      JSON.stringify({
        role: "assistant",
        metadata: { request_id: requestId, generation_model: "gpt-5-5", metrics: { input_tokens: input } },
      }),
      Math.floor(Date.now() / 1000),
    );
  return { file, database, insert };
}

const tokens = (records: readonly UsageRecord[]) =>
  records.map((record) => record.totals.uncachedInputTokens);

test("Devin reads only new rows, keeps compaction dedupe across reads, and rereads after deletes", async (t) => {
  const { file, database, insert } = await devinDatabase(t, { s1: "Title" });

  insert("s1", "a", 1);
  const first = await readDevinRecords(file, SINCE_MS);
  assert.ok(first.ok);
  assert.deepEqual(tokens(first.records), [1]);

  // A compaction copy of "a" stays out; only the new request is added.
  insert("s1", "a", 99);
  insert("s1", "b", 2);
  const second = await readDevinRecords(file, SINCE_MS, first.snapshot);
  assert.ok(second.ok);
  assert.deepEqual(tokens(second.records), [1, 2]);

  // A renamed session updates rows that were already read, and the snapshot
  // survives a restart as JSON.
  database.exec("UPDATE sessions SET title = 'Renamed'");
  const restored = decodeDevinSnapshot(JSON.parse(JSON.stringify(encodeDevinSnapshot(second.snapshot))));
  assert.ok(restored);
  const third = await readDevinRecords(file, SINCE_MS, restored);
  assert.ok(third.ok);
  assert.deepEqual(tokens(third.records), [1, 2]);
  assert.deepEqual(third.records.map((record) => record.sessionTitle), ["Renamed", "Renamed"]);
  assert.equal(third.snapshot.lastRowId, second.snapshot.lastRowId);

  // Deleting an already-read row forces a full reread.
  database.exec("DELETE FROM message_nodes WHERE row_id = 1");
  insert("s1", "c", 3);
  const fourth = await readDevinRecords(file, SINCE_MS, third.snapshot);
  assert.ok(fourth.ok);
  // With the original "a" gone, its compaction copy is the oldest billed row.
  assert.deepEqual(tokens(fourth.records), [99, 2, 3]);
});

test("Devin fork copies count once, under the session that made the request", async (t) => {
  const { file, insert } = await devinDatabase(t, { parent: "Parent", fork: "Parent (fork)" });

  // A fork copies the parent's rows (with later row ids), then makes its own
  // requests.
  insert("parent", "a", 1);
  insert("parent", "b", 2);
  insert("fork", "a", 1);
  insert("fork", "b", 2);
  insert("fork", "c", 3);
  const result = await readDevinRecords(file, SINCE_MS);
  assert.ok(result.ok);
  assert.deepEqual(
    result.records.map((record) => [record.sessionId, record.totals.uncachedInputTokens]),
    [["parent", 1], ["parent", 2], ["fork", 3]],
  );
});
