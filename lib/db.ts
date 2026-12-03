import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { and, count, eq, getTableColumns, inArray, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { drizzle as drizzleSqlite, type AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { DateTime } from "luxon";
import { matchesPid, parsePids } from "../v2/lib/notice-pids.mjs";
import type { FeedQuery } from "./feed";
import type { BoardId, BoardStatus, Notice, NoticeBlock } from "./model";
import { categorySearchText, hasInvertedRange, hasNonCriticalPhrase, nonCriticalTerm } from "./notice-filters";
import { countNonLiftedOfos } from "./notice-status";
import * as pg from "./schema-pg";
import * as sqlite from "./schema-sqlite";

const initialSchema = [
  `CREATE TABLE IF NOT EXISTS notices (
    board TEXT NOT NULL, pipeline TEXT NOT NULL, notice_id TEXT NOT NULL, title TEXT NOT NULL, source_type TEXT NOT NULL,
    critical INTEGER NOT NULL, posted_at TEXT, effective_from TEXT, effective_through TEXT, source_url TEXT NOT NULL,
    body TEXT NOT NULL, hash TEXT NOT NULL, category TEXT NOT NULL, emergency INTEGER NOT NULL, tolerances TEXT NOT NULL,
    PRIMARY KEY (board, pipeline, notice_id)
  )`,
  `CREATE TABLE IF NOT EXISTS board_status (
    board TEXT NOT NULL PRIMARY KEY, last_attempt TEXT NOT NULL, last_success TEXT, error TEXT, count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS sweep_lock (name TEXT NOT NULL PRIMARY KEY, owner TEXT NOT NULL, expires TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS feed_meta (name TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL)`,
];

export const retentionDays = 90;

async function connect(sqliteInitBusyTimeout: number) {
  const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (databaseUrl) {
    const client = postgres(databaseUrl, { max: 4, prepare: false, idle_timeout: 20 });
    try {
      await client.begin(async (transaction) => {
        await transaction`SELECT pg_advisory_xact_lock(662751904)`;
        for (const statement of initialSchema) await transaction.unsafe(statement);
        await transaction`ALTER TABLE notices ADD COLUMN IF NOT EXISTS body_blocks TEXT`;
      });
      return { kind: "pg" as const, db: drizzlePg(client) };
    } catch (error) {
      await client.end();
      throw error;
    }
  }
  if (process.env.VERCEL) throw new Error("Set DATABASE_URL or POSTGRES_URL to a persistent PostgreSQL database on Vercel.");
  const filename = resolve(/* turbopackIgnore: true */ process.env.SQLITE_PATH || ".data/notices.sqlite");
  mkdirSync(dirname(filename), { recursive: true });
  const client = new DatabaseSync(filename);
  try {
    client.function("ebb_lower", { deterministic: true }, (text) => String(text).toLowerCase());
    client.function("ebb_noncritical", { deterministic: true }, (text) => Number(hasNonCriticalPhrase(String(text))));
    client.function("ebb_pid_match", { deterministic: true }, (title, body, query) =>
      Number(matchesPid({ title: String(title), body: String(body) }, parsePids(String(query)))));
    client.exec(`PRAGMA busy_timeout = ${sqliteInitBusyTimeout}; PRAGMA journal_mode = WAL;`);
    for (const statement of initialSchema) client.exec(statement);
    if (!(client.prepare("PRAGMA table_info(notices)").all() as { name: string }[]).some((column) => column.name === "body_blocks")) {
      client.exec("ALTER TABLE notices ADD COLUMN body_blocks TEXT");
    }
    client.exec("PRAGMA busy_timeout = 5000;");
  } catch (error) {
    client.close();
    throw error;
  }
  function execute(query: string, params: SQLInputValue[], method: Parameters<AsyncRemoteCallback>[2]) {
    const statement = client.prepare(query);
    if (method === "run") {
      statement.run(...params);
      return { rows: [] };
    }
    if (method === "get") {
      const row = statement.get(...params);
      return { rows: row ? Object.values(row) : [] };
    }
    return { rows: statement.all(...params).map((row) => Object.values(row)) };
  }
  const db = drizzleSqlite(async (query, params, method) => execute(query, params, method), async (queries) => {
    client.exec("BEGIN IMMEDIATE");
    try {
      const results = queries.map(({ sql, params, method }) => execute(sql, params, method));
      client.exec("COMMIT");
      return results;
    } catch (error) {
      client.exec("ROLLBACK");
      throw error;
    }
  });
  function check() {
    client.exec("PRAGMA busy_timeout = 250;");
    try {
      client.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    } finally {
      client.exec("PRAGMA busy_timeout = 5000;");
    }
  }
  return { kind: "sqlite" as const, db, check };
}

const shared = globalThis as typeof globalThis & { ebbDb?: ReturnType<typeof connect> };
function database(sqliteInitBusyTimeout = 5000) {
  return shared.ebbDb ??= connect(sqliteInitBusyTimeout).catch((error) => {
    delete shared.ebbDb;
    throw error;
  });
}

export async function checkDatabase() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Database readiness check timed out.")), 3000);
  });
  try {
    await Promise.race([
      deadline,
      database(250).then(async (connection) => {
        if (connection.kind === "pg") await connection.db.execute(sql`SELECT 1`);
        else connection.check();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function noticeOrder(table: typeof pg.notices | typeof sqlite.notices) {
  return [sql`coalesce(${table.postedAt}, '') desc`, sql`${table.board}`, sql`${table.pipeline}`, sql`${table.id}`] as const;
}

const revisionKey = "revision";
const cache = globalThis as typeof globalThis & {
  ebbFeed?: { revision: string; includeBodyBlocks: boolean; notices: Promise<Notice[]> };
};

export async function readFeedVersion() {
  const connection = await database();
  const [revision, status] = connection.kind === "pg"
    ? await Promise.all([
      connection.db.select({ value: pg.meta.value }).from(pg.meta).where(eq(pg.meta.name, revisionKey)),
      connection.db.select().from(pg.status).orderBy(pg.status.board),
    ])
    : await Promise.all([
      connection.db.select({ value: sqlite.meta.value }).from(sqlite.meta).where(eq(sqlite.meta.name, revisionKey)).all(),
      connection.db.select().from(sqlite.status).orderBy(sqlite.status.board).all(),
    ]);
  return { revision: revision[0]?.value ?? "", status };
}

function noticeColumns<T extends { bodyBlocks: unknown }>(columns: T, includeBodyBlocks: boolean) {
  const { bodyBlocks, ...summary } = columns;
  return includeBodyBlocks ? { ...summary, bodyBlocks } : summary;
}

function feedWhere(table: typeof pg.notices | typeof sqlite.notices, kind: "pg" | "sqlite", query: FeedQuery) {
  const predicates: SQL[] = [];
  const { boards, categories, criticalOnly, range, terms } = query;
  const dbValues = (values: Iterable<string>) => sql.join([...values].map((value) => sql`${value}`), sql`, `);
  if (boards.length) predicates.push(sql`${table.board} in (${dbValues(boards)})`);
  if (categories.length) predicates.push(sql`${table.category} in (${dbValues(categories)})`);
  if (criticalOnly) predicates.push(eq(table.critical, 1));
  if (hasInvertedRange(range)) return sql`1 = 0`;
  const central = (date: string) => DateTime.fromISO(date, { zone: "America/Chicago" });
  const timestamp = (value: unknown) => kind === "pg" ? sql`${value}::timestamptz` : sql`julianday(${value})`;
  if (range.start) predicates.push(sql`${timestamp(table.postedAt)} >= ${timestamp(central(range.start).toUTC().toISO())}`);
  if (range.end) predicates.push(sql`${timestamp(table.postedAt)} < ${timestamp(central(range.end).plus({ days: 1 }).toUTC().toISO())}`);
  const pids = parsePids(query.pidQuery);
  if (pids.size) {
    predicates.push(kind === "sqlite" ? sql`ebb_pid_match(${table.title}, ${table.body}, ${query.pidQuery}) = 1` : sql`exists (
      select 1 from regexp_matches(upper(${table.title} || ' ' || ${table.body}) collate "C",
      '[A-Z0-9]+(?:[-_][A-Z0-9]+)*', 'g') as pid(parts) where parts[1] in (${dbValues(pids)})
    )`);
  }
  if (terms.length) {
    const aliases = sql.join(Object.entries(categorySearchText).map(([category, text]) => sql`when ${category} then ${text}`), sql` `);
    const searchText = sql.join([
      table.title, table.body, table.id, table.pipeline, table.board,
      sql`(case ${table.category} ${aliases} else '' end)`,
      sql`(case when ${table.critical} <> 0 then 'critical' else '' end)`,
      sql`(case when ${table.emergency} <> 0 then 'emergency' else '' end)`,
    ], kind === "pg" ? sql` || chr(10) || ` : sql` || char(10) || `);
    const lower = kind === "pg" ? sql`lower(${searchText})` : sql`ebb_lower(${searchText})`;
    for (const term of terms) {
      const contains = kind === "pg" ? sql`strpos(${lower}, ${term}) > 0` : sql`instr(${lower}, ${term}) > 0`;
      if (term === nonCriticalTerm) {
        const phrase = kind === "pg"
          ? sql`${lower} collate "C" ~ ${"(^|[^a-z0-9_])non([ \\t]+|-)critical($|[^a-z0-9_])"}`
          : sql`ebb_noncritical(${lower}) = 1`;
        predicates.push(or(contains, eq(table.category, "Non-Critical"), phrase)!);
      } else predicates.push(contains);
    }
  }
  return and(...predicates);
}

async function selectNotices(includeBodyBlocks: boolean, query?: FeedQuery) {
  const connection = await database();
  const where = query && feedWhere(connection.kind === "pg" ? pg.notices : sqlite.notices, connection.kind, query);
  const order = noticeOrder(connection.kind === "pg" ? pg.notices : sqlite.notices);
  const page = query?.page;
  const rows: (Omit<typeof sqlite.notices.$inferSelect, "bodyBlocks"> & { bodyBlocks?: string | null })[] = await (connection.kind === "pg"
    ? (() => {
      const select = connection.db.select(noticeColumns(getTableColumns(pg.notices), includeBodyBlocks)).from(pg.notices).where(where).orderBy(...order);
      return page ? select.limit(page.limit).offset(page.offset) : select;
    })()
    : (() => {
      const select = connection.db.select(noticeColumns(getTableColumns(sqlite.notices), includeBodyBlocks)).from(sqlite.notices).where(where).orderBy(...order);
      return (page ? select.limit(page.limit).offset(page.offset) : select).all();
    })());
  return rows.map(({ bodyBlocks, ...row }): Notice => ({
    ...row, ...(bodyBlocks ? { bodyBlocks: JSON.parse(bodyBlocks) } : {}),
    critical: Boolean(row.critical), emergency: Boolean(row.emergency), tolerances: JSON.parse(row.tolerances),
  }));
}

export function readNotices(revision: string, { includeBodyBlocks = true } = {}) {
  if (cache.ebbFeed?.revision !== revision || cache.ebbFeed.includeBodyBlocks !== includeBodyBlocks) {
    const notices = selectNotices(includeBodyBlocks);
    cache.ebbFeed = { revision, includeBodyBlocks, notices };
    notices.catch(() => {
      if (cache.ebbFeed?.notices === notices) delete cache.ebbFeed;
    });
  }
  return cache.ebbFeed.notices;
}

export async function readNoticeFeed(revision: string, query: FeedQuery) {
  const { boards, categories, terms, pidQuery, criticalOnly, range, page } = query;
  if (!page && !boards.length && !categories.length && !terms.length && !pidQuery && !criticalOnly && !range.start && !range.end) {
    return { notices: await readNotices(revision, { includeBodyBlocks: false }) };
  }
  if (!page) return { notices: await selectNotices(false, query) };

  const connection = await database();
  const table = connection.kind === "pg" ? pg.notices : sqlite.notices;
  const where = feedWhere(table, connection.kind, query);
  const allCounts = {
    total: count(),
    critical: sql<number>`count(case when ${table.critical} <> 0 then 1 end)`.mapWith(Number),
  };
  const [notices, [{ total }], [counts], ofos] = await Promise.all([
    selectNotices(false, query),
    connection.kind === "pg" ? connection.db.select({ total: count() }).from(pg.notices).where(where)
      : connection.db.select({ total: count() }).from(sqlite.notices).where(where).all(),
    connection.kind === "pg" ? connection.db.select(allCounts).from(pg.notices)
      : connection.db.select(allCounts).from(sqlite.notices).all(),
    connection.kind === "pg" ? connection.db.select({ title: pg.notices.title, category: pg.notices.category }).from(pg.notices).where(eq(pg.notices.category, "OFO"))
      : connection.db.select({ title: sqlite.notices.title, category: sqlite.notices.category }).from(sqlite.notices).where(eq(sqlite.notices.category, "OFO")).all(),
  ]);
  const { offset, limit } = page;
  return {
    notices,
    paging: { offset, limit, total, nextOffset: offset + limit < total ? offset + limit : null },
    counts: { ...counts, ofos: countNonLiftedOfos(ofos) },
  };
}

export async function readFeed() {
  const { revision, status } = await readFeedVersion();
  return { notices: await readNotices(revision), status };
}

export async function readNoticeBlocks(board: BoardId, pipeline: string, id: string) {
  const connection = await database();
  const matches = (table: typeof pg.notices | typeof sqlite.notices) => and(eq(table.board, board), eq(table.pipeline, pipeline), eq(table.id, id));
  const rows = connection.kind === "pg"
    ? await connection.db.select({ hash: pg.notices.hash, blocks: pg.notices.bodyBlocks }).from(pg.notices).where(matches(pg.notices))
    : await connection.db.select({ hash: sqlite.notices.hash, blocks: sqlite.notices.bodyBlocks }).from(sqlite.notices).where(matches(sqlite.notices)).all();
  return rows.length ? { hash: rows[0].hash, bodyBlocks: rows[0].blocks ? JSON.parse(rows[0].blocks) as NoticeBlock[] : null } : null;
}

function nextRevision() {
  const value = randomUUID();
  return { name: revisionKey, value };
}

function cachedFields(notice: Notice) {
  return {
    hash: notice.hash, category: notice.category, critical: Number(notice.critical), emergency: Number(notice.emergency),
    tolerances: JSON.stringify(notice.tolerances), effectiveFrom: notice.effectiveFrom, effectiveThrough: notice.effectiveThrough,
  };
}

function excluded(column: { name: string }) {
  return sql`excluded.${sql.identifier(column.name)}`;
}

function cacheDiffers(table: typeof pg.notices | typeof sqlite.notices, row: ReturnType<typeof cachedFields> | "excluded") {
  const incoming = <K extends keyof ReturnType<typeof cachedFields>>(key: K) =>
    row === "excluded" ? excluded(table[key]) : row[key];
  return or(
    ne(table.hash, incoming("hash")), ne(table.category, incoming("category")), ne(table.critical, incoming("critical")),
    ne(table.emergency, incoming("emergency")), ne(table.tolerances, incoming("tolerances")),
    sql`${table.effectiveFrom} IS DISTINCT FROM ${incoming("effectiveFrom")}`,
    sql`${table.effectiveThrough} IS DISTINCT FROM ${incoming("effectiveThrough")}`,
  );
}

function staleNotices(table: typeof pg.notices | typeof sqlite.notices, notices: Notice[], status: BoardStatus) {
  if (status.error || !notices.length) return null;
  const cutoff = new Date(Date.parse(status.lastAttempt) - retentionDays * 86_400_000).toISOString();
  return and(
    eq(table.board, status.board),
    notInArray(sql`${table.pipeline} || '|' || ${table.id}`, notices.map((notice) => `${notice.pipeline}|${notice.id}`)),
    sql`${table.postedAt} < ${cutoff}`,
    sql`${table.effectiveThrough} < ${cutoff}`,
  );
}

const pgNoticeBatchSize = 500;
const pgNoticeUpdates = Object.fromEntries(
  Object.entries(getTableColumns(pg.notices)).map(([key, column]) => [key, excluded(column)]),
);

export async function saveBoard(notices: Notice[], status: BoardStatus) {
  const connection = await database();
  const rows = notices.map((notice) => ({ ...notice, bodyBlocks: notice.bodyBlocks ? JSON.stringify(notice.bodyBlocks) : null, ...cachedFields(notice) }));
  const { board, lastSuccess, ...result } = status;
  const revision = nextRevision();
  if (connection.kind === "pg") {
    await connection.db.transaction(async (tx) => {
      const upsert = (chunk: typeof rows) => tx.insert(pg.notices).values(chunk).onConflictDoUpdate({
        target: [pg.notices.board, pg.notices.pipeline, pg.notices.id],
        set: pgNoticeUpdates, setWhere: cacheDiffers(pg.notices, "excluded"),
      });
      let chunk: typeof rows = [];
      const keys = new Set<string>();
      for (const row of rows) {
        const key = JSON.stringify([row.board, row.pipeline, row.id]);
        // PostgreSQL cannot upsert the same key twice in a single statement.
        if (chunk.length === pgNoticeBatchSize || keys.has(key)) {
          await upsert(chunk);
          chunk = [];
          keys.clear();
        }
        chunk.push(row);
        keys.add(key);
      }
      if (chunk.length) await upsert(chunk);
      const stale = staleNotices(pg.notices, notices, status);
      if (stale) await tx.delete(pg.notices).where(stale);
      await tx.insert(pg.status).values(status).onConflictDoUpdate({
        target: pg.status.board, set: { ...result, ...(lastSuccess ? { lastSuccess } : {}) },
      });
      await tx.insert(pg.meta).values(revision).onConflictDoUpdate({ target: pg.meta.name, set: revision });
    });
  } else {
    const stale = staleNotices(sqlite.notices, notices, status);
    await connection.db.batch([
      connection.db.insert(sqlite.status).values({ board, lastSuccess, ...result }).onConflictDoUpdate({
        target: sqlite.status.board, set: { ...result, ...(lastSuccess ? { lastSuccess } : {}) },
      }),
      ...rows.map((row) => connection.db.insert(sqlite.notices).values(row).onConflictDoUpdate({
        target: [sqlite.notices.board, sqlite.notices.pipeline, sqlite.notices.id], set: row, setWhere: cacheDiffers(sqlite.notices, row),
      })),
      ...(stale ? [connection.db.delete(sqlite.notices).where(stale)] : []),
      connection.db.insert(sqlite.meta).values(revision).onConflictDoUpdate({ target: sqlite.meta.name, set: revision }),
    ]);
  }
}

export async function updateCachedNotice(previousHash: string, notice: Notice) {
  const connection = await database();
  const result = cachedFields(notice);
  function matches(table: typeof pg.notices | typeof sqlite.notices) {
    return and(
      eq(table.board, notice.board), eq(table.pipeline, notice.pipeline), eq(table.id, notice.id), eq(table.hash, previousHash),
      cacheDiffers(table, result),
    );
  }
  const updated = connection.kind === "pg"
    ? await connection.db.update(pg.notices).set(result).where(matches(pg.notices)).returning({ id: pg.notices.id })
    : await connection.db.update(sqlite.notices).set(result).where(matches(sqlite.notices)).returning({ id: sqlite.notices.id }).all();
  if (!updated.length) return false;
  const revision = nextRevision();
  if (connection.kind === "pg") {
    await connection.db.insert(pg.meta).values(revision).onConflictDoUpdate({ target: pg.meta.name, set: revision });
  } else {
    await connection.db.insert(sqlite.meta).values(revision).onConflictDoUpdate({ target: sqlite.meta.name, set: revision }).run();
  }
  return true;
}

export async function claimSweep(owner: string) {
  const connection = await database();
  const row = { name: "notices", owner, expires: new Date(Date.now() + 330_000).toISOString() };
  const now = new Date().toISOString();
  const acquired = connection.kind === "pg"
    ? await connection.db.insert(pg.lock).values(row).onConflictDoUpdate({
      target: pg.lock.name, set: row, setWhere: lt(pg.lock.expires, now),
    }).returning()
    : await connection.db.insert(sqlite.lock).values(row).onConflictDoUpdate({
      target: sqlite.lock.name, set: row, setWhere: lt(sqlite.lock.expires, now),
    }).returning().all();
  return acquired.length > 0;
}

const cooldownKey = "manual-sweep-cooldown";
const legacyScheduledSlotKey = "last-scheduled-sweep";
export const scheduledSweepMaxAttempts = 3;

export async function scheduledSweepCompleted(slot: string) {
  const connection = await database();
  const completedKey = `scheduled-sweep-completed:${slot}`;
  const keys = [completedKey, legacyScheduledSlotKey];
  const rows = connection.kind === "pg"
    ? await connection.db.select().from(pg.meta).where(inArray(pg.meta.name, keys))
    : await connection.db.select().from(sqlite.meta).where(inArray(sqlite.meta.name, keys)).all();
  return rows.some(({ value }) => value === slot);
}

export async function reserveScheduledSweepAttempt(slot: string) {
  const connection = await database();
  const row = { name: `scheduled-sweep-attempts:${slot}`, value: "1" };
  const increment = (table: typeof pg.meta | typeof sqlite.meta) => ({
    set: { value: sql`CAST(CAST(${table.value} AS INTEGER) + 1 AS TEXT)` },
    setWhere: sql`CAST(${table.value} AS INTEGER) < ${scheduledSweepMaxAttempts}`,
  });
  const reserved = connection.kind === "pg"
    ? await connection.db.insert(pg.meta).values(row).onConflictDoUpdate({ target: pg.meta.name, ...increment(pg.meta) }).returning()
    : await connection.db.insert(sqlite.meta).values(row).onConflictDoUpdate({ target: sqlite.meta.name, ...increment(sqlite.meta) }).returning().all();
  return reserved.length > 0;
}

export async function recordScheduledSweep(slot: string) {
  const connection = await database();
  const row = { name: `scheduled-sweep-completed:${slot}`, value: slot };
  if (connection.kind === "pg") {
    await connection.db.insert(pg.meta).values(row).onConflictDoUpdate({ target: pg.meta.name, set: row });
  } else {
    await connection.db.insert(sqlite.meta).values(row).onConflictDoUpdate({ target: sqlite.meta.name, set: row }).run();
  }
}

export async function sweepCooldownSeconds() {
  const connection = await database();
  const rows = connection.kind === "pg"
    ? await connection.db.select().from(pg.lock).where(eq(pg.lock.name, cooldownKey))
    : await connection.db.select().from(sqlite.lock).where(eq(sqlite.lock.name, cooldownKey)).all();
  return rows.length ? Math.max(0, Math.ceil((Date.parse(rows[0].expires) - Date.now()) / 1000)) : 0;
}

export async function recordSweepFinish() {
  const connection = await database();
  const row = { name: cooldownKey, owner: "", expires: new Date(Date.now() + 300_000).toISOString() };
  if (connection.kind === "pg") {
    await connection.db.insert(pg.lock).values(row).onConflictDoUpdate({ target: pg.lock.name, set: row });
  } else {
    await connection.db.insert(sqlite.lock).values(row).onConflictDoUpdate({ target: sqlite.lock.name, set: row }).run();
  }
}

export async function releaseSweep(owner: string) {
  const connection = await database();
  if (connection.kind === "pg") {
    await connection.db.delete(pg.lock).where(and(eq(pg.lock.name, "notices"), eq(pg.lock.owner, owner)));
  } else {
    await connection.db.delete(sqlite.lock).where(and(eq(sqlite.lock.name, "notices"), eq(sqlite.lock.owner, owner))).run();
  }
}
