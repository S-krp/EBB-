import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

type Connection = { kind: "pg"; db: { $client: { end(): Promise<void> } } } | { kind: "sqlite" };
const runtime = globalThis as typeof globalThis & { ebbDb?: Promise<Connection>; ebbFeed?: unknown };

async function closeDatabase() {
  const connection = runtime.ebbDb;
  delete runtime.ebbDb;
  delete runtime.ebbFeed;
  const resolved = await connection?.catch(() => undefined);
  if (resolved?.kind === "pg") await resolved.db.$client.end();
}

// Gives the caller a fresh, empty database: PostgreSQL when TEST_DATABASE_URL is set, otherwise a temporary SQLite file.
export async function useTestDatabase(prefix: string, hooks: { after(fn: () => unknown): void }) {
  await closeDatabase();
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  hooks.after(closeDatabase);
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await sql`DROP TABLE IF EXISTS notices, board_status, sweep_lock, feed_meta`;
    } finally {
      await sql.end();
    }
    process.env.DATABASE_URL = url;
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env.SQLITE_PATH = join(dir, "notices.sqlite");
  hooks.after(() => rmSync(dir, { recursive: true, force: true }));
}
