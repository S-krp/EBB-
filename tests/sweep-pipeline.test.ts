import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSweep, readFeed, releaseSweep, saveBoard, scheduledSweepCompleted } from "../lib/db";
import { boardIds } from "../lib/model";
import { normalize } from "../lib/normalize";
import { sweep } from "../lib/sweep";
import { useTestDatabase } from "./test-db";

test("a sweep with every upstream down records each board's error and keeps stored notices", async (t) => {
  await useTestDatabase("ebb-sweep-failures-", t);

  const at = "2026-11-25T15:05:00.000Z";
  await saveBoard([normalize({
    board: "EPNG", pipeline: "El Paso Natural Gas", id: "1", title: "Stored notice", sourceType: "Critical", critical: true,
    postedAt: at, effectiveFrom: at, effectiveThrough: null, sourceUrl: "https://example.org/1", body: "Body",
  })], { board: "EPNG", lastAttempt: at, lastSuccess: at, error: null, count: 1 });

  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("connection refused");
  });
  const result = await sweep();

  assert.ok("status" in result, "Expected the sweep to run");
  const report = result.status;
  assert.deepEqual(report.map(({ board }) => board).sort(), [...boardIds].sort());
  for (const status of report) {
    assert.match(status.error ?? "", /connection refused/, status.board);
    assert.equal(status.lastSuccess, null, status.board);
  }
  const feed = await readFeed();
  assert.deepEqual(feed.notices.map(({ id }) => id), ["1"]);
  const epng = feed.status.find(({ board }) => board === "EPNG");
  assert.equal(epng?.lastSuccess, at);
  assert.match(epng?.error ?? "", /connection refused/);
});

test("a sweep keeps the most severe copy of a repeated notice and flags notices without metadata", async (t) => {
  await useTestDatabase("ebb-sweep-dedupe-", t);
  const doubleE = (id: number, category: string, subject: string) => ({ id, category, subject, typeDesc: "Notice", startDate: "2026-11-23 13:10:00", content: "<p>Body</p>" });
  const northern = { noticeType: "Force Majeure", postDateTime: "11/23/2026 01:10 PM", effectiveDateTime: "11/23/2026 01:10 PM", endDateTime: "12/31/2026 08:59 AM" };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/home/infopost/doublee")) return new Response("<html></html>", { headers: { "Set-Cookie": "JSESSIONID=abc; Path=/" } });
    if (url.includes("getNotifications.do")) return Response.json({ dataList: [
      doubleE(1, "Non-Critical", "Line pressure update"),
      doubleE(1, "Critical", "Line pressure update"),
      doubleE(2, "Non-Critical", "Compressor status update"),
      doubleE(2, "Non-Critical", "Planned maintenance at compressor station"),
      doubleE(2, "Non-Critical", "Compressor status update"),
    ] });
    const path = url.match(/\/wp-json\/api\/notices\/(.+)$/)?.[1];
    if (path === "critical") return Response.json({ data: { success: true, data: [{ ...northern, noticeId: "456", subject: "" }] } });
    if (path === "non-critical") return Response.json({ data: { success: true, data: [] } });
    if (path) return Response.json({ data: { success: true, data: [{ ...northern, noticeId: path, subject: "", noticeHtml: "<p>Body</p>" }] } });
    throw new Error("connection refused");
  });
  const result = await sweep();

  assert.ok("status" in result, "Expected the sweep to run");
  const status = new Map(result.status.map((board) => [board.board, board]));
  assert.equal(status.get("DE")?.count, 2);
  assert.equal(status.get("DE")?.error, null);
  assert.equal(status.get("NNG")?.error, "Invalid notice metadata");
  assert.equal(status.get("NNG")?.lastSuccess, null);
  const notices = (await readFeed()).notices.filter(({ board }) => board === "DE" || board === "NNG");
  assert.deepEqual(notices.map(({ board, id, critical, category }) => ({ board, id, critical, category })).sort((a, b) => a.id.localeCompare(b.id)), [
    { board: "DE", id: "1", critical: true, category: "Critical" },
    { board: "DE", id: "2", critical: false, category: "Maintenance" },
  ]);
});

test("the overall deadline aborts a paginated board, keeps finished writes and releases the scheduled sweep", { timeout: 10_000 }, async (t) => {
  await useTestDatabase("ebb-sweep-timeout-", t);
  const env = process.env;
  process.env = { ...env, SWEEP_TIMEOUT_MS: "5000" };
  t.after(() => { process.env = env; });
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const at = "2026-11-25T15:05:00.000Z";
  await saveBoard([normalize({
    board: "CG", pipeline: "Carlsbad Gateway", id: "old", title: "Stored notice", sourceType: "Critical", critical: true,
    postedAt: at, effectiveFrom: at, effectiveThrough: null, sourceUrl: "https://example.org/old", body: "Body",
  })], { board: "CG", lastAttempt: at, lastSuccess: at, error: null, count: 1 });

  const waiting = Promise.withResolvers<void>();
  let paged = 0;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("northernnaturalgas.com")) return Response.json({ data: { success: true, data: [] } });
    if (!url.includes("tspno=701")) throw new Error("connection refused");
    if (++paged === 1) return Response.json({ Total: 200, Data: [{
      NoticeId: 1, NoticeSubject: "Unsaved notice", NoticeSubType: null, NoticeCategoryDesc: "Critical",
      NoticeText: "<p>Body</p>", PostDatetime: at, NoticeEffDatetime: at, NoticeEndDatetime: "", ActionURL: "/1",
    }] });
    const signal = init.signal;
    assert.ok(signal);
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => {
        cancelled = true;
        reject(signal.reason);
      }, { once: true });
      waiting.resolve();
    });
  });

  const slot = "2026-11-25T15:00:00.000Z";
  const running = sweep({ slot });
  await waiting.promise;
  while (!t.signal.aborted) {
    const { status } = await readFeed();
    if (status.some(({ board }) => board === "DE") &&
        status.some(({ board, lastSuccess }) => board === "NNG" && lastSuccess)) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  t.mock.timers.tick(5000);
  const report = await running;
  assert.ok("status" in report);
  assert.equal(report.timedOut, true);
  assert.equal(report.status.find(({ board }) => board === "CG")?.error, "Sweep time limit exceeded.");
  assert.equal(cancelled, true);
  assert.equal(paged, 2);
  const feed = await readFeed();
  assert.deepEqual(feed.notices.map(({ id }) => id), ["old"]);
  assert.equal(feed.status.find(({ board }) => board === "CG")?.lastAttempt, at);
  assert.match(feed.status.find(({ board }) => board === "DE")?.error ?? "", /connection refused/);
  assert.ok(feed.status.find(({ board }) => board === "NNG")?.lastSuccess);
  assert.equal(await scheduledSweepCompleted(slot), false);
  assert.equal(await claimSweep("after-timeout"), true);
  await releaseSweep("after-timeout");
});

test("elapsed time stops pagination even before the abort timer fires", { timeout: 10_000 }, async (t) => {
  await useTestDatabase("ebb-sweep-elapsed-", t);
  const env = process.env;
  process.env = { ...env, SWEEP_TIMEOUT_MS: "5000" };
  t.after(() => { process.env = env; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  let pages = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const signal = init.signal!;
    if (!url.includes("tspno=701")) {
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (++pages > 1) throw new Error("A new page was requested after the deadline");
    const page = { Total: 200, Data: [{
      NoticeId: 1, NoticeSubject: "First page", NoticeSubType: null, NoticeCategoryDesc: "Critical",
      NoticeText: "<p>Body</p>", PostDatetime: "", NoticeEffDatetime: "", NoticeEndDatetime: "", ActionURL: "/1",
    }] };
    return Object.assign(Response.json(page), {
      async json() {
        assert.equal(signal.aborted, false);
        elapsed = 5000;
        return page;
      },
    });
  });

  const report = await sweep();
  assert.ok("status" in report);
  assert.equal(pages, 1);
  assert.equal(report.timedOut, true);
  assert.equal(report.status.find(({ board }) => board === "CG")?.error, "Sweep time limit exceeded.");
});
