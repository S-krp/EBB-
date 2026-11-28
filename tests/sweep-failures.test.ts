import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readFeed, saveBoard } from "../lib/db";
import { boardIds } from "../lib/model";
import { normalize } from "../lib/normalize";
import { sweep } from "../lib/sweep";

test("a sweep with every upstream down records each board's error and keeps stored notices", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ebb-sweep-failures-"));
  process.env.SQLITE_PATH = join(dir, "notices.sqlite");
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const at = "2026-11-25T15:05:00.000Z";
  await saveBoard([normalize({
    board: "EPNG", pipeline: "El Paso Natural Gas", id: "1", title: "Stored notice", sourceType: "Critical", critical: true,
    postedAt: at, effectiveFrom: at, effectiveThrough: null, sourceUrl: "https://example.org/1", body: "Body",
  })], { board: "EPNG", lastAttempt: at, lastSuccess: at, error: null, count: 1 });

  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("connection refused");
  });
  const report = await sweep();

  assert.ok(report);
  assert.deepEqual(report.map(({ board }) => board).sort(), [...boardIds].sort());
  for (const status of report) {
    assert.match(status.error ?? "", /connection refused/, status.board);
    assert.equal(status.lastSuccess, null, status.board);
  }
  const feed = await readFeed();
  assert.deepEqual(feed.notices.map(({ id }) => id), ["1"]);
  const epng = feed.status.find(({ board }) => board === "EPNG");
  assert.equal(epng?.lastSuccess, at);
  assert.match(epng?.error ?? "", /connection refused/);
});
