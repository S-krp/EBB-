import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { GET as getCron } from "../app/api/cron/route";
import { GET as getFeed } from "../app/api/feed/route";
import { GET as getHealth } from "../app/api/health/route";
import { GET as getNotice } from "../app/api/notices/[board]/[id]/route";
import { POST as postSweep } from "../app/api/sweep/route";
import { readFeed, readFeedVersion, readNoticeBlocks, readNotices, saveBoard } from "../lib/db";
import { boardIds, boards, type BoardStatus, type Notice } from "../lib/model";
import { normalize } from "../lib/normalize";
import { sweep } from "../lib/sweep";

const now = new Date("2026-02-04T15:07:00Z");
const pathFilter = process.argv[3];
const perBoard = 300;
const gridRows = 16;
const doubleERows = 48;
const fixtureCounts: Partial<Record<string, number>> = {
  EPNG: gridRows * 3, NGPL: gridRows * 3, GCX: gridRows * 3, PHP: gridRows * 3, DE: doubleERows,
};
const title = "Planned maintenance at the compressor station";
const body = "Transporters should monitor scheduled quantities during the outage. ".repeat(10).trim();
const html = `<p>${body}</p><table><tbody>${"<tr><td>Station 101</td><td>1234 Dth</td></tr>".repeat(12)}</tbody></table>`;
const blocks: Notice["bodyBlocks"] = [{ type: "table", rows: Array.from({ length: 12 }, () =>
  ["Station 101", "1234 Dth"].map((text) => ({ text, header: false, colSpan: 1, rowSpan: 1 }))) }];

const listings = new Map(["C", "N", "P"].map((type, typeIndex) => [type,
  `<table id="bench_DGNotices"><tbody>${Array.from({ length: gridRows }, (_, i) =>
    `<tr data-rowkey="[${1 + i + typeIndex * gridRows}]"><td><div><table><tbody><tr>
      <td>Notice</td><td>Maintenance</td><td>02/04/2026 09:00 AM</td><td>02/04/2026 09:00 AM</td>
      <td>02/05/2026 09:00 AM</td><td></td><td>${title}</td>
    </tr></tbody></table></div></td></tr>`).join("")}</tbody></table>`,
]));
const doubleEPayload = JSON.stringify({ dataList: Array.from({ length: doubleERows }, (_, i) => ({
  id: i + 1, category: "Non-Critical", subject: title, typeDesc: "Notice", startDate: "2026-02-04 09:00:00", content: html,
})) });

function upstreamFixture(input: RequestInfo | URL) {
  const url = new URL(String(input));
  switch (url.hostname) {
    case "pipeline2.kindermorgan.com":
      if (url.pathname === "/Notices/Notices.aspx") {
        const listing = listings.get(url.searchParams.get("type") ?? "");
        if (listing) return new Response(listing);
      }
      if (url.pathname === "/Notices/NoticeDetail.aspx") return new Response(`<div id="bench_Label12">${html}</div>`);
      break;
    case "trellis-agora.trellisenergy.com":
      if (url.pathname.endsWith("/home/infopost/doublee")) return new Response("", { headers: { "Set-Cookie": "JSESSIONID=bench" } });
      if (url.pathname.endsWith("/getNotifications.do")) return new Response(doubleEPayload);
      break;
    case "infopost.enbridge.com":
      if (url.pathname === "/api/notices-listings") return Response.json({ pipelines: [] });
      break;
    case "www.northernnaturalgas.com":
      if (url.pathname.startsWith("/wp-json/api/notices/")) return Response.json({ data: { success: true, data: [] } });
      break;
    case "web-prd.myquorumcloud.com":
      if (url.pathname.endsWith("/NoticePosting/GetNoticePostings")) return Response.json({ Data: [], Total: 0 });
      break;
    case "twtransfer.energytransfer.com":
      if (url.pathname.startsWith("/ipost/notice/")) return new Response("<table><tr><td>No Data to Display</td></tr></table>");
      break;
  }
  throw new Error(`Unexpected upstream request: ${url}`);
}

async function measure(name: string, n: number, run: () => unknown, setup?: () => void) {
  if (pathFilter && !name.includes(pathFilter)) return;
  const samples: number[] = [];
  for (let i = -Math.min(10, n); i < n; i++) {
    setup?.();
    const start = performance.now();
    await run();
    if (i >= 0) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1].toFixed(3);
  console.log(`${name.padEnd(32)} ${String(n).padStart(4)} ${[0.50, 0.95, 0.99].map((p) => percentile(p).padStart(9)).join("")}`);
}

async function checkResponse(response: Response, status: number) {
  assert.equal(response.status, status);
  return (await response.arrayBuffer()).byteLength;
}

function checkSweep(status: BoardStatus[]) {
  assert.equal(status.length, boardIds.length);
  for (const { board, count, error } of status) {
    assert.equal(error, null, board);
    assert.equal(count, fixtureCounts[board] ?? 0, board);
  }
}

async function main() {
  const n = Number(process.argv[2] ?? 120);
  assert.ok(Number.isSafeInteger(n) && n >= 100, "Use at least 100 iterations to estimate p99");
  const scratch = mkdtempSync(join(tmpdir(), "ebb-bench-"));
  const originalFetch = globalThis.fetch;
  try {
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.VERCEL;
    process.env.SQLITE_PATH = join(scratch, "notices.sqlite");
    process.env.CRON_SECRET = "local-benchmark";
    process.env.MANUAL_SWEEP_SECRET = "manual-benchmark";
    mock.timers.enable({ apis: ["Date"], now });
    globalThis.fetch = async (input) => upstreamFixture(input);
    const at = now.toISOString();
    let sample!: Notice;
    let sampleRows!: Notice[];
    let sampleStatus!: BoardStatus;
    for (const board of boardIds) {
      const rows = Array.from({ length: perBoard }, (_, i) => normalize({
        board, pipeline: boards[board].name, id: String(i + 1), title: i % 2 ? title : "Operational Flow Order",
        critical: i % 2 === 0, sourceType: "Notice", body, ...(i % 3 === 0 ? { bodyBlocks: blocks } : {}),
        postedAt: new Date(now.valueOf() - i * 3_600_000).toISOString(), effectiveFrom: at,
        effectiveThrough: null, sourceUrl: `https://example.org/${board}/${i + 1}`,
      }));
      const status = { board, count: rows.length, lastAttempt: at, lastSuccess: at, error: null };
      await saveBoard(rows, status);
      if (board === "EPNG") [sample, sampleRows, sampleStatus] = [rows[297], rows, status];
    }
    const sqlite = new DatabaseSync(process.env.SQLITE_PATH);
    try {
      const bumpRevision = sqlite.prepare("UPDATE feed_meta SET value = ? WHERE name = 'revision'");
      const resetCron = sqlite.prepare("DELETE FROM feed_meta WHERE name LIKE 'scheduled-sweep-%'");
      const resetCooldown = sqlite.prepare("DELETE FROM sweep_lock WHERE name = 'manual-sweep-cooldown'");
      const invalidateFeed = () => { bumpRevision.run(randomUUID()); };
      const feedURL = "http://localhost/api/feed";
      const first = await getFeed(new Request(feedURL));
      const etag = first.headers.get("etag");
      assert.ok(etag);
      const bytes = await checkResponse(first, 200);
      const total = boardIds.length * perBoard;
      assert.equal((await readFeed()).notices.length, total);
      console.log(`Node ${process.version}; ${total} stored notices / ${boardIds.length} boards; ${bytes} feed bytes; 240 scraped notices / sweep`);
      console.log(`${"path".padEnd(32)}    n       p50      p95      p99  (ms)`);
      await measure("GET /api/feed 304", n * 4, () => getFeed(new Request(feedURL, { headers: { "If-None-Match": etag } })).then((r) => checkResponse(r, 304)));
      await measure("GET /api/feed 200 warm", n, () => getFeed(new Request(feedURL)).then((r) => checkResponse(r, 200)));
      await measure("GET /api/feed 200 filtered", n, () => getFeed(new Request(`${feedURL}?board=EPNG&category=OFO`)).then((r) => checkResponse(r, 200)));
      await measure("GET /api/feed 200 new revision", n, () => getFeed(new Request(feedURL)).then((r) => checkResponse(r, 200)), invalidateFeed);
      await measure("GET /api/health", n * 4, () => getHealth().then((r) => checkResponse(r, 200)));
      const detailURL = `http://localhost/api/notices/${sample.board}/${sample.id}?${new URLSearchParams({ pipeline: sample.pipeline, hash: sample.hash })}`;
      await measure("GET /api/notices/:board/:id", n * 4, () => getNotice(new Request(detailURL), {
        params: Promise.resolve({ board: sample.board, id: sample.id }),
      }).then((r) => checkResponse(r, 200)));
      await measure("DB snapshot readFeed warm", n * 4, readFeed);
      await measure("DB snapshot readFeed cold", n, readFeed, invalidateFeed);
      await measure("DB feed revision + board status", n * 4, readFeedVersion);
      await measure("DB select + decode notices cold", n, () => readNotices(randomUUID()));
      await measure("DB select + decode drawer", n * 4, () => readNoticeBlocks(sample.board, sample.pipeline, sample.id));
      await measure("DB saveBoard 300 unchanged", n, () => saveBoard(sampleRows, sampleStatus));

      const initialSweep = await sweep();
      assert.ok("status" in initialSweep);
      checkSweep(initialSweep.status);
      await measure("Sweep fixture unchanged", n, async () => {
        const result = await sweep();
        assert.ok("status" in result);
        checkSweep(result.status);
      });
      const cron = () => getCron(new Request("http://localhost/api/cron", { headers: { Authorization: "Bearer local-benchmark" } }));
      await measure("GET /api/cron fixture", n, async () => {
        const result = await cron();
        assert.equal(result.status, 200);
        checkSweep((await result.json()).status);
      }, () => { resetCron.run(); });
      await measure("GET /api/cron completed", n * 4, async () => {
        const result = await cron();
        assert.equal(result.status, 200);
        assert.equal((await result.json()).reason, "completed");
      });
      const manual = () => postSweep(new Request("http://localhost/api/sweep", {
        method: "POST", headers: { Authorization: "Bearer manual-benchmark" },
      }));
      await measure("POST /api/sweep fixture", n, async () => {
        const result = await manual();
        assert.equal(result.status, 200);
        checkSweep((await result.json()).status);
      }, () => { resetCooldown.run(); });
      await measure("POST /api/sweep cooldown", n * 4, () => manual().then((r) => checkResponse(r, 429)));
    } finally {
      sqlite.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
