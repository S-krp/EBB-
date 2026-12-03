import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import postgres from "postgres";
import { readFeed, saveBoard } from "../lib/db";
import type { BoardId, BoardStatus } from "../lib/model";
import { normalize } from "../lib/normalize";
import { useTestDatabase } from "./test-db";

const previousRetentionDays = process.env.NOTICE_RETENTION_DAYS;
beforeEach(() => {
  delete process.env.NOTICE_RETENTION_DAYS;
});
afterEach(() => {
  if (previousRetentionDays === undefined) delete process.env.NOTICE_RETENTION_DAYS;
  else process.env.NOTICE_RETENTION_DAYS = previousRetentionDays;
});

test("a clean Transwestern sweep keeps recent stored notices and only prunes ones past retention", async (t) => {
  await useTestDatabase("ebb-retention-", t);

  const notice = (id: string, critical: boolean, postedAt: string, effectiveThrough: string | null) => normalize({
    board: "TW", pipeline: "Transwestern", id, title: `Notice ${id}`, sourceType: "Other", critical,
    postedAt, effectiveFrom: postedAt, effectiveThrough, sourceUrl: `https://example.org/${id}`, body: "Body",
  });
  const recentCritical = notice("1", true, "2026-11-24T12:00:00.000Z", null);
  const expired = notice("2", false, "2026-07-01T12:00:00.000Z", "2026-07-15T12:00:00.000Z");
  const current = notice("3", false, "2026-11-25T12:00:00.000Z", null);
  const status = (count: number) => {
    const at = "2026-11-25T15:05:00.000Z";
    return { board: "TW" as const, lastAttempt: at, lastSuccess: at, error: null, count };
  };
  const ids = async () => (await readFeed()).notices.map((stored) => stored.id).sort();

  await saveBoard([recentCritical, expired, current], status(3));
  await saveBoard([current], status(1));
  assert.deepEqual(await ids(), ["1", "3"]);

  await saveBoard([], status(0));
  assert.deepEqual(await ids(), ["1", "3"]);
});

const now = "2026-11-25T00:00:00.000Z";
const old = "2026-06-01T00:00:00.000Z";
const boundary = "2026-08-27T00:00:00.000Z";
const nextYear = "2027-01-01T00:00:00.000Z";
const status = (lastAttempt: string, count = 0, board: BoardId = "TW"): BoardStatus => ({
  board, lastAttempt, lastSuccess: lastAttempt, error: null, count,
});
const notice = (id: string, postedAt: string | null, effectiveThrough: string | null, pipeline = "Transwestern", board: BoardId = "TW") =>
  normalize({
    board, pipeline, id, title: `Notice ${id}`, sourceType: "Other", critical: false, postedAt,
    effectiveFrom: postedAt, effectiveThrough, sourceUrl: "https://example.org", body: "Body",
  });
const ids = async () => (await readFeed()).notices.map(({ id }) => id).sort();

test("only a clean sweep prunes, including an empty result, and logs board-local counts", async (t) => {
  await useTestDatabase("ebb-retention-", t);
  const log = t.mock.method(console, "info", () => {});
  await saveBoard([notice("expired", old, old), notice("active", old, nextYear)], status(old, 2));
  await saveBoard([notice("other-board", old, old, "El Paso", "EPNG")], status(old, 1, "EPNG"));
  const failure = { ...status(now), lastSuccess: null, error: "Upstream unavailable" };
  assert.deepEqual(await saveBoard([], failure), { pruned: 0, remaining: 2 });
  assert.deepEqual(await saveBoard([notice("partial", now, null)], { ...failure, count: 1 }), { pruned: 0, remaining: 3 });
  assert.deepEqual(await ids(), ["active", "expired", "other-board", "partial"]);

  assert.deepEqual(await saveBoard([], status(now)), { pruned: 1, remaining: 2 });
  assert.deepEqual(await ids(), ["active", "other-board", "partial"]);
  assert.deepEqual(log.mock.calls.at(-1)?.arguments, ["EBB notice retention", { board: "TW", pruned: 1, remaining: 2 }]);
});

test("retention uses last seen for missing dates and joins on the exact listing key", async (t) => {
  await useTestDatabase("ebb-retention-", t);
  const listed = notice("b|c", old, old, "a");
  const collision = notice("c", old, old, "a|b");
  const refreshed = notice("refreshed", old, null);
  await saveBoard([
    listed, collision, refreshed, notice("open", old, null), notice("undated", null, old),
    notice("no-dates", null, null), notice("undated-active", null, nextYear), notice("boundary", null, null),
  ], status(old, 8));
  await saveBoard([notice("boundary", null, null)], { ...status(boundary, 1), lastSuccess: null, error: "Partial" });
  await saveBoard([refreshed], { ...status("2026-11-24T00:00:00.000Z", 1), lastSuccess: null, error: "Partial" });
  assert.deepEqual(await saveBoard([listed], status(now, 1)), { pruned: 4, remaining: 4 });
  assert.deepEqual(await ids(), ["boundary", "b|c", "refreshed", "undated-active"]);
});

test("positive retention overrides the default; invalid and nonpositive values use 90 days", async (t) => {
  await useTestDatabase("ebb-retention-", t);
  const middle = "2026-10-01T00:00:00.000Z";
  await saveBoard([notice("default-boundary", boundary, boundary), notice("between-windows", middle, middle)], status(old, 2));
  for (const value of ["invalid", "Infinity", "0", "-1"]) {
    process.env.NOTICE_RETENTION_DAYS = value;
    await saveBoard([notice("expired", old, old)], status(old, 1));
    assert.deepEqual(await saveBoard([], status(now)), { pruned: 1, remaining: 2 }, value);
  }
  process.env.NOTICE_RETENTION_DAYS = "30";
  assert.deepEqual(await saveBoard([], status(now)), { pruned: 2, remaining: 0 });
});

test("legacy notices get a full retention window from migration for missing dates", async (t) => {
  await useTestDatabase("ebb-retention-", t);
  const create = `CREATE TABLE notices (
    board TEXT NOT NULL, pipeline TEXT NOT NULL, notice_id TEXT NOT NULL, title TEXT NOT NULL, source_type TEXT NOT NULL,
    critical INTEGER NOT NULL, posted_at TEXT, effective_from TEXT, effective_through TEXT, source_url TEXT NOT NULL,
    body TEXT NOT NULL, hash TEXT NOT NULL, category TEXT NOT NULL, emergency INTEGER NOT NULL, tolerances TEXT NOT NULL,
    PRIMARY KEY (board, pipeline, notice_id)
  )`;
  const insert = `INSERT INTO notices VALUES (
    'TW', 'Transwestern', 'legacy', 'Legacy', '', 0, '2020-01-01T00:00:00.000Z', NULL, NULL,
    'https://example.org', '', 'legacy', 'Non-Critical', 0, '[]'
  )`;
  if (process.env.TEST_DATABASE_URL) {
    const db = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
    try {
      await db.unsafe(create);
      await db.unsafe(insert);
    } finally {
      await db.end();
    }
  } else {
    const db = new DatabaseSync(process.env.SQLITE_PATH!);
    try {
      db.exec(create);
      db.exec(insert);
    } finally {
      db.close();
    }
  }
  const start = Date.now();
  const at = (days: number) => status(new Date(start + days * 86_400_000).toISOString());
  assert.deepEqual(await saveBoard([], at(89)), { pruned: 0, remaining: 1 });
  assert.deepEqual(await saveBoard([], at(91)), { pruned: 1, remaining: 0 });
});
