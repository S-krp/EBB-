import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import nextServer from "next/server.js";
import { GET, POST } from "../app/api/engine/route.js";
import { engine } from "../lib/engine.mjs";

test("route scenarios show upcoming OFOs and capacity constraints before the Evening deadline", async (t) => {
  const now = Date.parse("2026-10-31T22:55:00Z");
  const iso = (time) => new Date(time).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(console, "info", () => {});
  t.mock.method(nextServer, "after", () => {});
  const notice = { board: "PHP", category: "OFO", sourceUrl: "https://example.com/board" };
  const katySegment = "php-katy-oasis";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === `${process.env.V1_NOTICE_FEED_URL}?category=OFO`) {
      return Response.json({
        status: [{ board: "PHP", lastSuccess: iso(now) }],
        notices: [
          { ...notice, id: "1", title: "Starts soon", effectiveFrom: iso(now + 30_000) },
          { ...notice, id: "2", title: "Ends soon", effectiveThrough: iso(now + 30_000) },
          { ...notice, id: "3", board: "GCX", title: "Different board" },
        ],
      });
    }
    assert.equal(url, process.env.OAC_FEED_URL);
    return Response.json({
      segments: [
        { edgeId: "agua-blanca-waha", oac: 50_000 },
        { edgeId: katySegment, oac: 1 },
        { edgeId: "gcx-agua-dulce-tejas", oac: 50_000 },
      ].map((segment) => ({ ...segment, asOf: iso(now), sourceUrl: notice.sourceUrl })),
    });
  });
  const vars = {
    V1_NOTICE_FEED_URL: "https://example.com/notices", OAC_FEED_URL: "https://example.com/capacity",
    NEO4J_URI: "", ALERT_WEBHOOK_URL: "",
  };
  for (const [key, value] of Object.entries(vars)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }

  const evaluate = async () => {
    const response = await POST(new Request("http://localhost/api/engine", {
      method: "POST",
      body: JSON.stringify({ origin: "delaware", supplyPrice: 2.25, demand: 35000, markets: { katy: 3.1, "agua-dulce": 3.1, hsc: 3.35 } }),
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await GET(new Request("http://localhost/api/engine"));
  const etag = initial.headers.get("ETag");
  assert.ok(etag);
  assert.match(initial.headers.get("Cache-Control"), /no-cache/);
  const snapshot = await initial.json();
  const unchanged = await GET(new Request("http://localhost/api/engine", { headers: { "If-None-Match": etag } }));
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");
  const first = await evaluate();
  assert.deepEqual(first.cycles, snapshot.cycles);
  assert.equal(first.cycles[0].name, "Evening");
  assert.equal(first.cycles[0].remainingMs, 300_000);
  const php = (evaluation) => evaluation.result.routes.flatMap(({ segments }) => segments).find(({ id }) => id === katySegment);
  assert.equal(php(first).constrained, true);
  assert.equal(php(first).capacitySource, "reported");
  assert.deepEqual(php(first).ofos.map(({ title, upcoming }) => [title, upcoming]), [
    ["Starts soon", true], ["Ends soon", false],
  ]);
  assert.ok(first.result.routes.some(({ feasible, segments }) =>
    feasible && segments.some(({ ofos }) => ofos.some(({ title }) => title === "Different board"))));

  t.mock.timers.tick(45_000);
  const later = await evaluate();
  assert.equal(later.asOf, first.asOf);
  assert.deepEqual(php(later).ofos.map(({ title, upcoming }) => [title, upcoming]), [["Starts soon", false]]);

  t.mock.timers.tick(20_000);
  const refreshed = await GET(new Request("http://localhost/api/engine", { headers: { "If-None-Match": etag } }));
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.headers.get("ETag"), etag);
});

test("API publishes refreshed snapshots while a webhook delivery pass is in flight", async (t) => {
  const now = Date.parse("2026-10-31T22:55:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const engineKey = Symbol.for("ebb-permian-v2-engine");
  const priorEngine = globalThis[engineKey];
  delete globalThis[engineKey];
  t.after(() => {
    if (priorEngine === undefined) delete globalThis[engineKey];
    else globalThis[engineKey] = priorEngine;
  });
  const vars = {
    V1_NOTICE_FEED_URL: "https://example.com/webhook-test-notices", OAC_FEED_URL: "",
    NEO4J_URI: "", ALERT_WEBHOOK_URL: "https://example.com/webhook",
  };
  for (const [key, value] of Object.entries(vars)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }

  const firstDelivery = Promise.withResolvers();
  const posts = [];
  const afterResponse = [];
  t.mock.method(nextServer, "after", (task) => { afterResponse.push(task); });
  let noticeCount = 1;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === vars.ALERT_WEBHOOK_URL) {
      posts.push(JSON.parse(options.body).id);
      return posts.length === 1 ? firstDelivery.promise : new Response(null, { status: 204 });
    }
    assert.equal(url, `${vars.V1_NOTICE_FEED_URL}?category=OFO`);
    return Response.json({
      status: [{ board: "PHP", lastSuccess: new Date().toISOString() }],
      notices: Array.from({ length: noticeCount }, (_, i) => ({
        id: String(i), board: "PHP", category: "OFO", title: "OFO", sourceUrl: url,
      })),
    });
  });

  const read = async () => {
    const response = await Promise.race([GET(), setImmediate()]);
    assert.ok(response, "Snapshot response must not wait for the webhook");
    assert.equal(response.status, 200);
    return response.json();
  };
  let delivery;
  try {
    await engine().delivery();
    const first = await read();
    assert.equal(first.asOf, new Date(now).toISOString());
    assert.deepEqual(first.alerts.map(({ id }) => id), ["ofo:PHP:0:OFO"]);
    assert.deepEqual(posts, ["ofo:PHP:0:OFO"]);
    assert.equal(afterResponse.length, 1);
    delivery = afterResponse[0]();
    assert.equal(delivery, engine().delivery());
    assert.equal(await Promise.race([delivery.then(() => "finished"), setImmediate("pending")]), "pending");

    noticeCount = 2;
    t.mock.timers.tick(60_000);
    const next = await read();
    assert.equal(next.asOf, new Date(now + 60_000).toISOString());
    assert.deepEqual(next.alerts.map(({ id }) => id), ["ofo:PHP:1:OFO", "ofo:PHP:0:OFO"]);
    assert.deepEqual(posts, ["ofo:PHP:0:OFO"]);
    assert.equal(afterResponse[1](), delivery);

    const request = new Request("http://localhost/api/engine", {
      method: "POST",
      body: JSON.stringify({ origin: "delaware", supplyPrice: 2.25, demand: 35000, markets: { katy: 3.1, "agua-dulce": 3.1, hsc: 3.35 } }),
    });
    const response = await Promise.race([POST(request), setImmediate()]);
    assert.ok(response, "Solver response must not wait for the webhook");
    assert.equal(response.status, 200);
    assert.equal(afterResponse[2](), delivery);
  } finally {
    firstDelivery.resolve(new Response(null, { status: 204 }));
    await delivery;
    await setImmediate();
  }

  t.mock.timers.tick(60_000);
  await read();
  assert.deepEqual(posts, ["ofo:PHP:0:OFO", "ofo:PHP:1:OFO"]);
});
