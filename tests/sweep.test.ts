import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { POST } from "../app/api/sweep/route";
import { claimSweep, recordSweepFinish, releaseSweep, sweepCooldownSeconds } from "../lib/db";
import { useTestDatabase } from "./test-db";

function useSweepSecrets(t: TestContext, manual: string) {
  const env = process.env;
  process.env = { ...env, MANUAL_SWEEP_SECRET: manual, CRON_SECRET: "cron-only" };
  t.after(() => { process.env = env; });
}

test("manual sweeps fail closed without a separate token and reject cross-site requests", async (t) => {
  useSweepSecrets(t, "");
  const request = (headers?: HeadersInit) => new Request("http://localhost/api/sweep", { method: "POST", headers });
  const unconfigured = await POST(request());
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(await unconfigured.json(), { error: "Manual sweeps are not configured." });

  process.env.MANUAL_SWEEP_SECRET = "operator";
  assert.equal((await POST(request())).status, 401);
  assert.equal((await POST(request({ Authorization: "Bearer cron-only" }))).status, 401);
  assert.equal((await POST(request({ Authorization: "Bearer intruder" }))).status, 401);
  assert.equal((await POST(request({ Authorization: "Bearer invalid!" }))).status, 401);
  assert.equal((await POST(request({ Authorization: "Bearer operator", "Sec-Fetch-Site": "cross-site" }))).status, 403);
});

test("prevents immediate re-sweeps and exposes Retry-After", async (t) => {
  useSweepSecrets(t, "operator");
  await useTestDatabase("ebb-sweep-", t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-25T00:02:24.650Z") });
  const request = new Request("http://localhost/api/sweep", { method: "POST", headers: { Authorization: "Bearer operator" } });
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
