import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GET } from "../app/api/health/route";

test("health returns 503 on Railway without PostgreSQL and does not create SQLite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ebb-health-"));
  const env = process.env;
  const sqliteDir = join(dir, "data");
  process.env = { ...env, RAILWAY_ENVIRONMENT_ID: "test-env", SQLITE_PATH: join(sqliteDir, "notices.sqlite") };
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.VERCEL;
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });

  const response = await GET();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: false });
  assert.equal(existsSync(sqliteDir), false);
});

test("health returns non-cacheable 503 for an unusable database and 200 for a fresh SQLite database", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ebb-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.VERCEL;
  delete process.env.RAILWAY_ENVIRONMENT_ID;

  const file = join(dir, "file");
  writeFileSync(file, "");
  process.env.SQLITE_PATH = join(file, "notices.sqlite");
  const unavailable = await GET();
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.deepEqual(await unavailable.json(), { ok: false });

  process.env.SQLITE_PATH = join(dir, "notices.sqlite");
  const ready = await GET();
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ready.json(), { ok: true });
});
