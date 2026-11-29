import assert from "node:assert/strict";
import { test } from "node:test";
import { readFeed, saveBoard } from "../lib/db";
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
