import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import cron from "node-cron";
import { recordScheduledSweep, scheduledSweepCompleted } from "../lib/db";
import { startWorker } from "../lib/worker";

test("the worker skips completed and unscheduled slots and records a new scheduled slot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ebb-worker-"));
  process.env.SQLITE_PATH = join(dir, "notices.sqlite");
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const schedule = t.mock.method(cron, "schedule", cron.createTask);
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/api/notices-listings")) return Response.json({ pipelines: [] });
    throw new Error("Board unavailable");
  });
  startWorker();
  const run = schedule.mock.calls[0].arguments[1];
  assert(typeof run === "function");
  const tick = (iso: string) => {
    const date = new Date(iso);
    return run({ date, triggeredAt: date, dateLocalIso: iso });
  };

  const completed = "2026-11-25T04:00:00.000Z";
  await recordScheduledSweep(completed);
  await tick("2026-11-25T04:00:00Z");
  await tick("2026-11-25T08:00:00Z");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await scheduledSweepCompleted(completed), true);

  const next = "2026-11-25T15:00:00.000Z";
  await tick(next);
  assert(fetch.mock.callCount() > 0);
  assert.equal(await scheduledSweepCompleted(next), true);
});
