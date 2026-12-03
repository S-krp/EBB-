import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GET } from "../app/api/feed/route";
import { GET as getNotice } from "../app/api/notices/[board]/[id]/route";
import { readFeed, saveBoard } from "../lib/db";
import type { Snapshot } from "../lib/model";
import { normalize } from "../lib/normalize";
import { useTestDatabase } from "./test-db";

before(() => useTestDatabase("ebb-feed-", { after }));

const lastAttempt = "2026-11-25T00:00:00.000Z";
const status = { board: "EPNG" as const, lastAttempt, lastSuccess: lastAttempt, error: null, count: 2 };
const notice = (id: string, title: string, postedAt = lastAttempt, effectiveThrough: string | null = null) => normalize({
  board: "EPNG", pipeline: "El Paso Natural Gas", id, title, sourceType: "", critical: false, postedAt,
  effectiveFrom: postedAt, effectiveThrough, sourceUrl: `https://example.org/${id}`, body: "",
});
const get = (query = "", etag?: string) =>
  GET(new Request(`http://localhost/api/feed${query}`, { headers: etag ? { "If-None-Match": etag } : {} }));

test("the feed answers unchanged polls with 304 and filters by board and category", async () => {
  await saveBoard([notice("1", "Operational Flow Order"), notice("2", "Planned maintenance")], status);

  const first = await get();
  const etag = first.headers.get("etag")!;
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-cache");
  assert.equal(((await first.json()) as Snapshot).notices.length, 2);

  const unchanged = await get("", `W/${etag}`);
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");

  const ofo = await get("?category=OFO");
  assert.notEqual(ofo.headers.get("etag"), etag);
  assert.deepEqual(((await ofo.json()) as Snapshot).notices.map(({ id }) => id), ["1"]);
  assert.deepEqual(((await (await get("?board=TW")).json()) as Snapshot).notices, []);

  await saveBoard([notice("1", "Operational Flow Order lifted"), notice("2", "Planned maintenance")], status);
  const changed = await get("", etag);
  assert.equal(changed.status, 200);
  const lifted = ((await changed.json()) as { notices: (Snapshot["notices"][number] & { lifted: boolean })[] }).notices;
  assert.deepEqual(lifted.map(({ id, title, lifted }) => [id, title, lifted]).sort(), [
    ["1", "Operational Flow Order lifted", true], ["2", "Planned maintenance", false],
  ]);
  const pagedOfo = await (await get("?category=OFO&limit=1")).json();
  assert.equal(pagedOfo.notices[0].lifted, true);
});

test("successful sweeps prune notices that left the board and ended more than 90 days ago", async () => {
  const old = "2026-07-01T00:00:00.000Z";
  await saveBoard([
    notice("3", "Old maintenance", old, old), notice("4", "Old open-ended notice", old),
    notice("5", "Old but ongoing", old, "2026-12-31T00:00:00.000Z"), { ...notice("7", "Undated notice"), postedAt: null, effectiveFrom: null },
  ], status);
  await saveBoard([notice("6", "Current notice")], { ...status, error: "Partial board failure", lastSuccess: null });
  assert.deepEqual((await readFeed()).notices.map(({ id }) => id).sort(), ["1", "2", "3", "4", "5", "6", "7"]);

  await saveBoard([notice("6", "Current notice")], status);
  assert.deepEqual((await readFeed()).notices.map(({ id }) => id).sort(), ["1", "2", "4", "5", "6", "7"]);
});

test("loads table blocks only for the selected notice, not the polling feed", async () => {
  const bodyBlocks = [{ type: "table" as const, rows: [[{ text: "301839", header: false, colSpan: 1, rowSpan: 1 }]] }];
  const formatted = normalize({ ...notice("8", "Location Performance Update"), bodyBlocks });
  await saveBoard([formatted], status);
  assert.deepEqual((await readFeed()).notices.find(({ id }) => id === "8")?.bodyBlocks, bodyBlocks);
  const feed = await (await get()).json() as Snapshot;
  assert.equal("bodyBlocks" in feed.notices.find(({ id }) => id === "8")!, false);
  assert.deepEqual((await readFeed()).notices.find(({ id }) => id === "8")?.bodyBlocks, bodyBlocks);
  const detail = (pipeline: string, board = "EPNG", id = "8", hash = formatted.hash) => getNotice(
    new Request(`http://localhost/api/notices/${board}/${id}?${new URLSearchParams({ pipeline, hash })}`),
    { params: Promise.resolve({ board, id }) },
  );
  assert.deepEqual(await (await detail(formatted.pipeline)).json(), { bodyBlocks });
  assert.deepEqual(await (await detail(formatted.pipeline, "EPNG", "6", notice("6", "Current notice").hash)).json(), { bodyBlocks: null });
  assert.equal((await detail("Other pipeline")).status, 404);
  assert.equal((await detail(formatted.pipeline, "TW")).status, 404);
  assert.equal((await detail(formatted.pipeline, "invalid")).status, 400);
  const updated = normalize({ ...formatted, effectiveFrom: "2026-11-26T00:00:00.000Z", bodyBlocks: [{ type: "text", text: "New revision" }] });
  await saveBoard([updated], status);
  assert.equal((await detail(formatted.pipeline)).status, 409);
  assert.deepEqual(await (await detail(updated.pipeline, "EPNG", "8", updated.hash)).json(), { bodyBlocks: updated.bodyBlocks });
});

test("SQL pages have stable ties, whole-feed counts, and separate cache validators", async () => {
  const postedAt = "2026-11-26T00:00:00.000Z";
  const rows = ["page-c", "page-a", "page-b"].map((id) => notice(id, "Paged maintenance", postedAt));
  await saveBoard(rows, status);
  const getPage = (offset: number, etag?: string) => get(`?q=Paged+maintenance&category=Maintenance&board=EPNG&limit=2&offset=${offset}`, etag);
  const first = await getPage(0);
  const etag = first.headers.get("etag")!;
  assert.equal((await getPage(0, etag)).status, 304);
  const data = await first.json();
  assert.deepEqual(data.notices.map(({ id }: { id: string }) => id), ["page-a", "page-b"]);
  assert.deepEqual(data.paging, { limit: 2, offset: 0, total: 3, nextOffset: 2 });
  assert.equal(data.counts.total, (await readFeed()).notices.length);
  assert.equal(data.counts.ofos, 0);
  assert.deepEqual(data.status, [status]);
  const second = await getPage(2, etag);
  assert.notEqual(second.headers.get("etag"), etag);
  assert.equal(second.status, 200);
  const last = await second.json();
  assert.deepEqual(last.notices.map(({ id }: { id: string }) => id), ["page-c"]);
  assert.deepEqual(last.paging, { limit: 2, offset: 2, total: 3, nextOffset: null });
  assert.deepEqual((await (await getPage(4)).json()).paging, { limit: 2, offset: 4, total: 3, nextOffset: null });
  const defaultPage = await (await get("?offset=0")).json();
  assert.equal(defaultPage.paging.limit, 25);
  const legacy = await (await get("?board=TW&board=EPNG&category=OFO&category=Maintenance")).json();
  assert.equal(legacy.paging, undefined);
  assert.equal(legacy.notices.length > last.notices.length, true);
  for (const invalid of ["limit=0", "limit=101", "limit=1.5", "offset=-1", "offset=9007199254740992"]) {
    assert.equal((await get(`?${invalid}`)).status, 400);
  }
});

test("text, PID, critical and inclusive Central date filters run before paging", async () => {
  const title = "Non-critical flow update";
  const rows = [
    { id: "exact", postedAt: "2026-03-08T06:00:00.000Z", body: "Meter AB_12-04 limited" },
    { id: "partial", postedAt: "2026-03-09T04:59:59.999Z", body: "Meter AB_12-040 limited" },
    { id: "late", postedAt: "2026-03-09T05:00:00.000Z", body: "Meter AB_12-04 limited" },
    { id: "early", postedAt: "2026-03-08T05:59:59.999Z", body: "Meter AB_12-04 limited" },
  ].map((row) => normalize({ ...notice(row.id, title), ...row, critical: true }));
  await saveBoard(rows, { ...status, lastAttempt: "2026-03-10T00:00:00.000Z" });
  const filters = "?q=EPNG+non+critical+LIMITED&pid=ab_12-04&critical=1&from=2026-03-08&through=2026-03-08&limit=1";
  const data = await (await get(filters)).json();
  assert.deepEqual(data.paging, { limit: 1, offset: 0, total: 1, nextOffset: null });
  assert.equal(data.notices[0].id, "exact");
});

test("SQL text search accepts the full query within limits and rejects queries beyond them", async () => {
  const word = "a".repeat(200);
  const terms = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi";
  const matching = normalize({ ...notice("search-bounds", "Search bounds"), body: `${terms} ${word}` });
  const partial = normalize({ ...notice("partial-search-bounds", "Partial search bounds"), body: terms.slice(0, -3) });
  await saveBoard([matching, partial], status);
  const search = (q: string) => get(`?${new URLSearchParams({ q, limit: "1" })}`);
  for (const valid of [word, terms]) {
    const accepted = await search(valid);
    assert.equal(accepted.status, 200);
    const data = await accepted.json();
    assert.equal(data.paging.total, 1);
    assert.equal(data.notices[0].id, matching.id);
  }
  for (const [invalid, error] of [
    [`${word}x`, "Search must be 200 characters or fewer."],
    [`${terms} missing`, "Search must contain 16 words or fewer."],
  ]) {
    const rejected = await search(invalid);
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error });
  }
});
