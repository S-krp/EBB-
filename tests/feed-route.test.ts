import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { GET } from "../app/api/feed/route";
import { GET as getNotice } from "../app/api/notices/[board]/[id]/route";
import { GET as getStatus } from "../app/api/status/route";
import { readFeed, saveBoard, updateCachedNotice } from "../lib/db";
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

test("status-only writes do not invalidate notice bodies; notice writes and pruning do", async () => {
  const statusRequest = (query = "") => getStatus(new Request(`http://localhost/api/status${query}`));
  const readStatus = async () => (await statusRequest()).json();
  const old = "2026-06-01T00:00:00.000Z";
  const entry = normalize({ ...notice("9", "Old maintenance", old, old), body: "Full body to preserve for searching." });
  const request = "?view=notices&board=EPNG";
  await saveBoard([entry], status);
  const first = await statusRequest();
  assert.equal(first.headers.get("vercel-cdn-cache-control"), "public, s-maxage=15");
  const initial = await first.json();
  const feed = await get(request);
  const etag = feed.headers.get("etag")!;
  const payload = await feed.json();
  assert.equal(payload.noticesRevision, initial.noticesRevision);
  assert.equal(payload.notices.find(({ id }: { id: string }) => id === "9").body, entry.body);
  assert.deepEqual(Object.keys(payload).sort(), ["notices", "noticesRevision"]);
  assert.equal(typeof initial.nextSweep, "string");
  assert.equal("notices" in initial, false);

  const lastAttempt = "2026-11-26T00:00:00.000Z";
  await saveBoard([entry], { ...status, lastAttempt, lastSuccess: lastAttempt });
  await saveBoard([], { ...status, lastAttempt, lastSuccess: null, error: "Temporary failure" });
  const fresh = await statusRequest("?fresh=1");
  assert.equal(fresh.headers.get("cache-control"), "no-store");
  assert.equal(fresh.headers.get("vercel-cdn-cache-control"), null);
  const latest = await fresh.json();
  assert.deepEqual(latest.status, [{ ...status, lastAttempt, lastSuccess: lastAttempt, error: "Temporary failure" }]);
  assert.equal(latest.noticesRevision, initial.noticesRevision);
  assert.equal((await get(request, etag)).status, 304);

  assert.equal(await updateCachedNotice(entry.hash, { ...entry, critical: !entry.critical }), true);
  const afterUpdate = (await readStatus()).noticesRevision;
  assert.notEqual(afterUpdate, initial.noticesRevision);
  await saveBoard([notice("6", "Current notice")], status);
  assert.notEqual((await readStatus()).noticesRevision, afterUpdate);
  const afterPrune = await get(request, etag);
  assert.equal(afterPrune.status, 200);
  assert.equal((await afterPrune.json()).notices.some(({ id }: { id: string }) => id === "9"), false);
});
