import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { GET } from "../app/api/cron/route";
import { claimSweep, recordScheduledSweep, releaseSweep, scheduledSweepCompleted } from "../lib/db";
import { boardIds } from "../lib/model";
import { useTestDatabase } from "./test-db";

test("cron rejects unauthorized calls, dedupes late calls and skips outside the catch-up window", async (t) => {
  process.env.CRON_SECRET = "test-secret";
  await useTestDatabase("ebb-cron-", t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-25T06:07:00Z") });

  const url = "http://localhost/api/cron";
  const request = new Request(url, { headers: { Authorization: "Bearer test-secret" } });
  assert.equal((await GET(new Request(url))).status, 401);

  const slot = "2026-11-25T04:00:00.000Z";
  assert.equal(await scheduledSweepCompleted(slot), false);
  assert.equal(await claimSweep("active-owner"), true);
  assert.deepEqual(await (await GET(request)).json(), {
    skipped: "A sweep is already running.", reason: "running",
  });
  await releaseSweep("active-owner");
  await recordScheduledSweep(slot);
  assert.deepEqual(await (await GET(request)).json(), {
    skipped: "The scheduled slot has already completed.", reason: "completed",
  });
  assert.equal(await claimSweep("next-owner"), true);
  await releaseSweep("next-owner");
  assert.equal(await scheduledSweepCompleted("2026-11-25T15:00:00.000Z"), false);

  t.mock.timers.tick(83 * 60_000);
  assert.deepEqual(await (await GET(request)).json(), { skipped: "No scheduled slot within the catch-up window.", reason: "outside-hours" });
});

test("cron retries a total failure and dedupes once a board succeeds", async (t) => {
  process.env.CRON_SECRET = "test-secret";
  await useTestDatabase("ebb-cron-retry-", t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-29T22:07:20Z") });
  const slot = "2026-11-29T19:00:00.000Z";
  const request = new Request("http://localhost/api/cron", { headers: { Authorization: "Bearer test-secret" } });
  let recovered = false;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (recovered && url.includes("/api/notices-listings")) return Response.json({ pipelines: [] });
    return new Response(null, { status: 503 });
  });

  const failed = await (await GET(request)).json();
  assert.equal(failed.status.length, boardIds.length);
  assert(failed.status.every(({ error }: { error: string | null }) => error));
  assert.equal(await scheduledSweepCompleted(slot), false);

  recovered = true;
  const retried = await (await GET(request)).json();
  assert.equal(retried.status.length, boardIds.length);
  assert.deepEqual(retried.status.filter(({ error }: { error: string | null }) => error === null)
    .map(({ board }: { board: string }) => board), ["LINK"]);
  assert.equal(await scheduledSweepCompleted(slot), true);

  const attempts = fetch.mock.callCount();
  assert.equal((await (await GET(request)).json()).reason, "completed");
  assert.equal(fetch.mock.callCount(), attempts);
});

test("cron exhausts the retry budget only for the failing slot", async (t) => {
  process.env.CRON_SECRET = "test-secret";
  await useTestDatabase("ebb-cron-budget-", t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-25T15:07:00Z") });
  const request = new Request("http://localhost/api/cron", { headers: { Authorization: "Bearer test-secret" } });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));

  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await (await GET(request)).json()).status.length, boardIds.length);
  }
  const attempts = fetch.mock.callCount();
  assert.deepEqual(await (await GET(request)).json(), {
    skipped: "The scheduled slot has used all its attempts.", reason: "retry-exhausted",
  });
  assert.equal(fetch.mock.callCount(), attempts);
  assert.equal(await scheduledSweepCompleted("2026-11-25T15:00:00.000Z"), false);

  t.mock.timers.tick(4 * 60 * 60_000);
  assert.equal((await (await GET(request)).json()).status.length, boardIds.length);
  assert(fetch.mock.callCount() > attempts);
});

test("cron accepts only signed, unexpired GitHub OIDC tokens for this audience and main branch", async (t) => {
  const secret = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  t.after(() => {
    if (secret !== undefined) process.env.CRON_SECRET = secret;
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-25T08:07:00Z") });

  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const wrongKey = (await generateKeyPair("RS256")).privateKey;
  const kid = "github-test-key";
  const jwk = { ...await exportJWK(publicKey), kid, alg: "RS256" };
  const issuer = "https://token.actions.githubusercontent.com";
  const audience = "https://ebb-watch.vercel.app";
  const fetchKeys = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(String(input), `${issuer}/.well-known/jwks`);
    return Response.json({ keys: [jwk] });
  });
  const claims = {
    iss: issuer,
    aud: audience,
    repository: "S-krp/EBB-",
    ref: "refs/heads/main",
    exp: Date.now() / 1000 + 300,
  };
  async function send(payload: JWTPayload, key = privateKey) {
    const token = await new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid }).sign(key);
    return GET(new Request("http://localhost/api/cron", { headers: { Authorization: `Bearer ${token}` } }));
  }
  const accepted = await send(claims);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { skipped: "No scheduled slot within the catch-up window.", reason: "outside-hours" });
  assert.equal(fetchKeys.mock.callCount(), 1);

  for (const [claim, value] of [
    ["iss", "https://issuer.example"],
    ["aud", "https://other.example"],
    ["repository", "someone/EBB-"],
    ["ref", "refs/heads/feature"],
    ["exp", Date.now() / 1000 - 1],
    ["exp", undefined],
  ] as const) {
    assert.equal((await send({ ...claims, [claim]: value })).status, 401, claim);
  }
  assert.equal((await send(claims, wrongKey)).status, 401);
});
