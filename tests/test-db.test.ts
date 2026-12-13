import assert from "node:assert/strict";
import { test } from "node:test";
import { useTestDatabase as setupTestDatabase } from "./test-db";

test("refuses non-test PostgreSQL targets before database setup", async (t) => {
  const previous = process.env.TEST_DATABASE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = previous;
  });

  const hooks = { after: () => assert.fail("Invalid URLs must be rejected before database setup") };
  for (const url of ["postgres://localhost/ebb", "postgresql://localhost/ebb_test_backup", "postgres://localhost", "postgres://[", "https://localhost/ebb_test"]) {
    process.env.TEST_DATABASE_URL = url;
    await assert.rejects(setupTestDatabase("ebb-guard-", hooks), {
      message: "TEST_DATABASE_URL must name a PostgreSQL database ending in _test",
    });
  }
});
