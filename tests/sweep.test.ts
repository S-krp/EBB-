import assert from "node:assert/strict";
import { test } from "node:test";
import { POST } from "../app/api/sweep/route";
import { claimSweep, recordSweepFinish, releaseSweep, sweepCooldownSeconds } from "../lib/db";
import { useTestDatabase } from "./test-db";

test("prevents immediate anonymous re-sweeps and exposes Retry-After", async (t) => {
  await useTestDatabase("ebb-sweep-", t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-25T00:02:24.650Z") });
  const request = new Request("http://localhost/api/sweep", { method: "POST" });
  assert.equal(await claimSweep("recent-run"), true);
  assert.equal((await POST(request)).status, 409);
  await recordSweepFinish();
  await releaseSweep("recent-run");

  t.mock.timers.tick(20_000);
  const response = await POST(request);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "280");
  assert.match((await response.json()).error, /wait 280 seconds/);

  assert.equal(await claimSweep("scheduled-run"), true);
  await releaseSweep("scheduled-run");
  t.mock.timers.tick(280_000);
  assert.equal(await sweepCooldownSeconds(), 0);
});
