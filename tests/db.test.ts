import assert from "node:assert/strict";
import { test } from "node:test";
import { getTableColumns } from "drizzle-orm";
import type { Sql } from "postgres";
import { readFeed, saveBoard, updateCachedNotice } from "../lib/db";
import type { BoardStatus } from "../lib/model";
import { normalize } from "../lib/normalize";
import { notices } from "../lib/schema-pg";
import { useTestDatabase } from "./test-db";

test("uses POSTGRES_URL on Vercel when DATABASE_URL is empty", async () => {
  const env = process.env;
  process.env = { ...env, VERCEL: "1", DATABASE_URL: "", POSTGRES_URL: "postgres://[" };
  try {
    await assert.rejects(readFeed(), { code: "ERR_INVALID_URL" });
  } finally {
    process.env = env;
  }
});

test("refreshes cached derived fields even when the hash matches", async (t) => {
  await useTestDatabase("ebb-db-", t);

  const postedAt = "2026-11-25T00:00:00.000Z";
  const status = { board: "LINK" as const, lastAttempt: postedAt, lastSuccess: postedAt, error: null, count: 1 };
  const refreshed = normalize({
    board: "LINK", pipeline: "Algonquin Gas Transmission", id: "1", title: "Operational Flow Order",
    sourceType: "Capacity Constraint", critical: true, postedAt, effectiveFrom: postedAt, effectiveThrough: null,
    sourceUrl: "https://example.org/notices/1", body: "Imbalance tolerance is 5%.",
  });
  const stale = {
    ...refreshed, category: "Non-Critical" as const, critical: false, emergency: true,
    tolerances: [], effectiveFrom: null, effectiveThrough: postedAt,
  };

  await saveBoard([stale], status);
  await saveBoard([refreshed], status);
  assert.deepEqual((await readFeed()).notices, [refreshed]);

  await saveBoard([stale], status);
  assert.equal(await updateCachedNotice("older-hash", refreshed), false);
  assert.equal(await updateCachedNotice(stale.hash, refreshed), true);
  assert.deepEqual((await readFeed()).notices, [refreshed]);
  assert.equal(await updateCachedNotice(refreshed.hash, refreshed), false);

  const withTable = normalize({ ...refreshed, bodyBlocks: [{ type: "table", rows: [[
    { text: "Loc", header: true, colSpan: 1, rowSpan: 1 },
    { text: "", header: false, colSpan: 1, rowSpan: 1 },
  ]] }] });
  assert.notEqual(withTable.hash, refreshed.hash);
  await saveBoard([withTable], status);
  assert.deepEqual((await readFeed()).notices, [withTable]);
  await saveBoard([refreshed], status);
  assert.deepEqual((await readFeed()).notices, [refreshed]);
});

test("batches Postgres notice writes without changing per-row conflict handling", async (t) => {
  await useTestDatabase("ebb-db-batch-", t);

  const postedAt = "2026-11-25T00:00:00.000Z";
  const rows = Array.from({ length: 501 }, (_, index) => normalize({
    board: "LINK", pipeline: "Algonquin Gas Transmission", id: String(index), title: "Planned maintenance",
    sourceType: "Maintenance", critical: false, postedAt, effectiveFrom: null, effectiveThrough: null,
    sourceUrl: `https://example.org/notices/${index}`, body: "Maintenance is planned.",
    bodyBlocks: [{ type: "text", text: "Maintenance is planned." }],
  }));
  const [existing, toRefresh] = rows;
  const status: BoardStatus = { board: "LINK", count: rows.length, lastAttempt: postedAt, lastSuccess: postedAt, error: null };
  await saveBoard([existing, { ...toRefresh, effectiveFrom: postedAt }], { ...status, count: 2 });

  const runtime = globalThis as typeof globalThis & {
    ebbDb?: Promise<{ kind: "pg"; db: { $client: Sql } } | { kind: "sqlite" }>;
  };
  const connection = await runtime.ebbDb;
  assert.ok(connection);
  const pgBatchSizes: number[] = [];
  if (connection.kind === "pg") {
    const columnCount = Object.keys(getTableColumns(notices)).length;
    connection.db.$client.options.debug = (_, query, parameters) => {
      if (query.startsWith('insert into "notices"')) pgBatchSizes.push(parameters.length / columnCount);
    };
  }

  const sameCache = { ...existing, body: "Ignored when the cached fields match." };
  const duplicate = { ...rows.at(-1)!, body: "Also ignored after the first copy was inserted." };
  await saveBoard([sameCache, ...rows.slice(1), duplicate], status);
  if (connection.kind === "pg") assert.deepEqual(pgBatchSizes, [500, 1, 1]);
  const feed = await readFeed();
  assert.deepEqual(new Map(feed.notices.map((notice) => [notice.id, notice])), new Map(rows.map((notice) => [notice.id, notice])));
  assert.deepEqual(feed.status, [status]);

  pgBatchSizes.length = 0;
  await saveBoard([], { ...status, count: 0, lastSuccess: null, error: "Fetch failed" });
  assert.deepEqual(pgBatchSizes, []);
  assert.deepEqual((await readFeed()).status, [{ ...status, count: 0, error: "Fetch failed" }]);
});
