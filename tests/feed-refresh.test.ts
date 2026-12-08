import assert from "node:assert/strict";
import { test } from "node:test";
import { createFeedRefresh } from "../lib/feed-refresh";
import type { FeedStatus, Snapshot } from "../lib/model";

test("a delayed poll cannot overwrite a newer feed snapshot or show an obsolete error", async (t) => {
  const delayedSuccess = Promise.withResolvers<Response>();
  const delayedError = Promise.withResolvers<Response>();
  const current = { status: [], notices: [], nextSweep: "2027-03-14T23:00:00.000Z" } satisfies Snapshot;
  const status = { status: current.status, nextSweep: current.nextSweep, noticesRevision: "r1" } satisfies FeedStatus;
  const responses = [delayedSuccess.promise, delayedError.promise, Promise.resolve(Response.json(status))];
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string) => {
    urls.push(url);
    return url.startsWith("/api/feed")
      ? Promise.resolve(Response.json({ notices: current.notices, noticesRevision: "r1" }))
      : responses.shift();
  });

  const setSnapshot = t.mock.fn<(snapshot: Snapshot) => void>();
  const setFeedError = t.mock.fn<(error: string) => void>();
  const refresh = createFeedRefresh(setSnapshot, setFeedError);
  const firstPoll = refresh();
  const secondPoll = refresh();
  await refresh({ fresh: true });
  delayedSuccess.resolve(Response.json({ ...status, noticesRevision: "old", nextSweep: "2027-03-14T18:00:00.000Z" }));
  delayedError.reject(new Error("offline"));
  await Promise.all([firstPoll, secondPoll]);

  assert.deepEqual(setSnapshot.mock.calls.map(({ arguments: args }) => args), [[current]]);
  assert.deepEqual(setFeedError.mock.calls.map(({ arguments: args }) => args), [[""]]);
  assert.deepEqual(urls, ["/api/status", "/api/status", "/api/status?fresh=1", "/api/feed?view=notices"]);
});

test("status updates reuse the installed notice revision; a stale CDN revision cannot force a full transfer", async (t) => {
  const current = { status: [], notices: [], nextSweep: "2027-03-14T23:00:00.000Z" } satisfies Snapshot;
  const headers = { ETag: '"r1"' };
  const nextSweep = "2027-03-15T03:00:00.000Z";
  const status = { status: current.status, nextSweep: current.nextSweep, noticesRevision: "r1" };
  const statuses = [status, { ...status, nextSweep }, { ...status, nextSweep, noticesRevision: "older" }];
  const responses = [
    Response.json({ notices: current.notices, noticesRevision: "r1" }, { headers }),
    new Response(null, { status: 304, headers }),
  ];
  const requests: (RequestInit | undefined)[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    if (url === "/api/status") return Promise.resolve(Response.json(statuses.shift()));
    requests.push(init);
    return Promise.resolve(responses.shift());
  });

  const setSnapshot = t.mock.fn<(snapshot: Snapshot) => void>();
  const setFeedError = t.mock.fn<(error: string) => void>();
  const refresh = createFeedRefresh(setSnapshot, setFeedError);
  await refresh();
  await refresh();
  await refresh();

  assert.deepEqual(requests, [{ cache: "no-store" }, { cache: "no-store", headers: { "If-None-Match": '"r1"' } }]);
  assert.deepEqual(setSnapshot.mock.calls.map(({ arguments: args }) => args), [[current], [{ ...current, nextSweep }], [{ ...current, nextSweep }]]);
  assert.deepEqual(setFeedError.mock.calls.map(({ arguments: args }) => args), [[""], [""], [""]]);
});

test("a notice body download that started before a manual refresh cannot overwrite it", async (t) => {
  const download = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const status = { status: [], nextSweep: "2027-03-14T23:00:00.000Z" };
  let noticeRequests = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/status")) {
      const fresh = url.includes("fresh");
      if (fresh) assert.equal(init?.cache, "no-store");
      return Response.json({ ...status, noticesRevision: fresh ? "r2" : "r1" });
    }
    if (++noticeRequests === 1) {
      started.resolve();
      return download.promise;
    }
    return Response.json({ notices: [{ id: "new" }], noticesRevision: "r2" });
  });
  const setSnapshot = t.mock.fn<(snapshot: Snapshot) => void>();
  const refresh = createFeedRefresh(setSnapshot, () => {});
  const old = refresh();
  await started.promise;
  await refresh({ fresh: true });
  download.resolve(Response.json({ notices: [{ id: "old" }], noticesRevision: "r1" }));
  await old;
  await refresh();
  assert.deepEqual(setSnapshot.mock.calls.map(({ arguments: args }) => args), [
    [{ ...status, notices: [{ id: "new" }] }], [{ ...status, notices: [{ id: "new" }] }],
  ]);
  assert.equal(noticeRequests, 2);
});
