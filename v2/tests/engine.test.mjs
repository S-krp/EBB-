import assert from "node:assert/strict";
import test from "node:test";
import { alertTracker } from "../lib/alerts.mjs";
import { cycleClock } from "../lib/cycles.mjs";
import { readCapacity, readNotices } from "../lib/feeds.mjs";
import { corridorGraph, memoryGraph, withCapacity } from "../lib/graph.mjs";
import { graphStore } from "../lib/neo4j.mjs";
import { matchesPid, parsePids } from "../lib/notice-pids.mjs";
import { solve } from "../lib/solver.mjs";

const now = Date.parse("2026-07-20T18:00:00Z");
const iso = (time) => new Date(time).toISOString();
const sourceUrl = "https://example.com/board";
const jsonFeed = (data) => async () => Response.json(data);
const input = { origin: "delaware", supplyPrice: 2.25, demand: 35000, markets: { katy: 3.1, "agua-dulce": 3.1, hsc: 4 } };

test("the default graph isolates snapshots and cites the published benchmarks rather than seeding OAC", async () => {
  const store = graphStore({});
  const graph = await store.read();
  assert.equal(store.name, "In-memory");
  assert.deepEqual(graph, corridorGraph);
  assert.deepEqual(Object.fromEntries(graph.edges.map(({ id, tariff, fuel }) => [id, [tariff, fuel]])), {
    "agua-blanca-waha": [0.195, 0.0075], "php-katy-oasis": [0.5136, 0.045], "gcx-agua-dulce-tejas": [0.46, 0.04],
    "php-lockhart": [0.5136, 0.045], "hpl-hsc": [0.3125, 0.013],
  });
  for (const edge of graph.edges) {
    for (const url of [edge.pointSourceUrl, edge.rateSourceUrl, edge.designSourceUrl]) {
      assert.equal(new URL(url).protocol, "https:");
    }
    assert.equal(edge.capacity, null);
    assert.equal(edge.capacitySource, "unreported");
  }
  graph.edges[0].capacity = 1;
  assert.equal((await store.read()).edges[0].capacity, null);
  assert.throws(() => memoryGraph({ ...graph, nodes: [] }), /Invalid corridor segment/);
  assert.throws(() => graphStore({ NEO4J_URI: "neo4j://localhost" }), /credentials/);
});

test("fuel and tariffs are charged on grossed-up inlet volume", () => {
  const graph = {
    nodes: [{ id: "a", kind: "receipt" }, { id: "b", kind: "interconnect" }, { id: "c", kind: "delivery" }],
    edges: [
      { id: "ab", from: "a", to: "b", fuel: 0.2, tariff: 1, capacity: 125 },
      { id: "bc", from: "b", to: "c", fuel: 0.2, tariff: 2, capacity: 100 },
      { id: "back", from: "b", to: "a", fuel: 0, tariff: 0, capacity: 999 },
    ],
  };
  const result = solve(graph, { origin: "a", demand: 80, supplyPrice: 3, markets: { c: 12 } });
  assert.equal(result.routes.length, 1);
  assert.deepEqual(result.cheapest.segments.map(({ required }) => required), [125, 100]);
  assert.equal(result.cheapest.deliveredCost, 8.75);
  assert.equal(result.bestNetback.netback, 5.08);
  assert.equal(result.bestNetback.margin, 3.25);
});

test("unverified OAC permits cost comparisons without claiming routes are feasible", () => {
  const ofo = { board: "GCX", key: "GCX:1", title: "Imbalance OFO" };
  const result = solve(corridorGraph, input, [ofo]);
  assert.equal(result.cheapest.destination, "agua-dulce");
  assert.equal(result.bestNetback.destination, "hsc");
  assert.deepEqual(result.cheapest.segments.find(({ id }) => id === "gcx-agua-dulce-tejas").ofos, [ofo]);
  assert.deepEqual(result.bestNetback.path, ["delaware", "waha", "lockhart", "hsc"]);
  assert.ok(result.routes.every((route) => !route.feasible && route.capacityStatus === "unverified"));
  const blocked = solve(withCapacity(corridorGraph, [{ edgeId: "agua-blanca-waha", oac: 0 }]), input);
  assert.equal(blocked.cheapest, null);
  assert.equal(blocked.bestNetback, null);
  assert.ok(blocked.routes.every((route) => route.capacityStatus === "constrained"));
  assert.throws(() => solve(corridorGraph, { ...input, demand: 0 }), /positive delivered volume/);
});

test("destination rankings preserve unverified paths and omit constrained paths", () => {
  const { cheapestByDestination: { katy, "agua-dulce": aguaDulce, hsc } } = solve(corridorGraph, input);
  assert.deepEqual(katy.path, ["delaware", "waha", "katy"]);
  assert.deepEqual(aguaDulce.path, ["delaware", "waha", "agua-dulce"]);
  assert.deepEqual(hsc.path, ["delaware", "waha", "lockhart", "hsc"]);
  assert.equal(hsc.capacityStatus, "unverified");
  assert.equal(hsc.feasible, false);
  assert.equal(hsc.fuelVolume, hsc.inletVolume - input.demand);
  assert.ok(Math.abs(hsc.inletVolume - input.demand / (0.9925 * 0.955 * 0.987)) < 1e-9);

  const constrained = solve(withCapacity(corridorGraph, [{ edgeId: "hpl-hsc", oac: 0 }]), input);
  assert.equal(constrained.cheapestByDestination.katy.capacityStatus, "unverified");
  assert.equal(constrained.cheapestByDestination.hsc, null);
  assert.equal(constrained.routes.find(({ destination }) => destination === "hsc").capacityStatus, "constrained");
});

test("only fresh normalized OAC replaces unknown capacity and zero OAC can block a route", async () => {
  const capacity = await readCapacity({ OAC_FEED_URL: sourceUrl }, new Set(corridorGraph.edges.map(({ id }) => id)), now,
    jsonFeed({ segments: [
      { edgeId: "gcx-agua-dulce-tejas", oac: 0, scheduledVolume: 100, asOf: iso(now), sourceUrl },
      { edgeId: "php-katy-oasis", oac: 0, asOf: iso(now - 13 * 3600000), sourceUrl },
    ] }));
  assert.equal(capacity.status, "partial");
  const graph = withCapacity(corridorGraph, capacity.rows);
  assert.equal(graph.edges.find(({ id }) => id === "php-katy-oasis").capacitySource, "unreported");
  const gcx = graph.edges.find(({ id }) => id === "gcx-agua-dulce-tejas");
  assert.equal(gcx.capacitySource, "reported");
  assert.equal(gcx.scheduledVolume, 100);
  const result = solve(graph, input);
  assert.equal(result.cheapest.destination, "katy");
  assert.ok(result.routes.some((route) => route.segments.some(({ id, constrained }) => id === gcx.id && constrained)));
});

test("a route fits reported OAC only when all its segments report enough capacity", () => {
  const rows = [{ edgeId: "agua-blanca-waha", oac: 50000 }, { edgeId: "php-katy-oasis", oac: 50000 }];
  const result = solve(withCapacity(corridorGraph, rows), input);
  assert.deepEqual(result.routes.filter(({ feasible }) => feasible).map(({ destination }) => destination), ["katy"]);
  assert.equal(result.routes.find(({ destination }) => destination === "katy").capacityStatus, "fits-reported");
});

test("old generic segment IDs cannot apply legacy OAC to the sourced routes", async () => {
  const edgeIds = new Set(corridorGraph.edges.map(({ id }) => id));
  const segments = ["del-waha", "php-katy", "gcx-agua"].map((edgeId) => ({ edgeId, oac: 0, asOf: iso(now), sourceUrl }));
  const capacity = await readCapacity({ OAC_FEED_URL: sourceUrl }, edgeIds, now, jsonFeed({ segments }));
  assert.deepEqual(capacity.rows, []);
  const result = solve(withCapacity(corridorGraph, capacity.rows), input);
  assert.ok(result.routes.every(({ capacityStatus }) => capacityStatus === "unverified"));
});

test("routing retains the newest reported capacity through replays and expires old observations", async () => {
  const tracker = alertTracker({ log: { info() {}, warn() {} } });
  const earlier = { edgeId: "gcx-agua-dulce-tejas", oac: 90000, asOf: iso(now - 2000), sourceUrl };
  const latest = { ...earlier, oac: 0, asOf: iso(now) };
  await tracker.observe([], [earlier], now - 2000);
  await tracker.observe([], [latest], now);
  const replayAt = now + 2000;
  const alerts = await tracker.observe([], [earlier], replayAt);
  assert.deepEqual(alerts.map(({ delta }) => delta), [-90000]);
  assert.deepEqual(tracker.capacityAt(replayAt), [latest]);
  const graph = withCapacity(corridorGraph, tracker.capacityAt(replayAt));
  assert.equal(solve(graph, input).cheapest.destination, "katy");
  assert.deepEqual(tracker.capacityAt(now + 12 * 3600000 + 1), []);
  assert.equal(solve(withCapacity(corridorGraph, []), input).cheapest.capacityStatus, "unverified");
});

test("v1 feed reports partial coverage and keeps only relevant non-expired OFOs", async () => {
  const notice = { id: "1", board: "PHP", title: "OFO", category: "OFO", sourceUrl };
  const data = await readNotices({}, new Set(["PHP", "GCX"]), now, jsonFeed({
    status: [{ board: "PHP", lastSuccess: iso(now - 2000) }],
    notices: [
      { ...notice, effectiveFrom: iso(now + 3000) },
      { ...notice, id: "2", effectiveThrough: iso(now - 3000) },
      { ...notice, id: "3", board: "TW" },
      { ...notice, id: "4", category: "Maintenance" },
    ],
  }));
  assert.equal(data.status, "partial");
  assert.deepEqual(data.missed, ["GCX"]);
  assert.deepEqual(data.notices.map(({ key, upcoming }) => [key, upcoming]), [["PHP:1:OFO", true]]);
});

test("lifted OFOs stay listed as lifted but never become route cautions or alerts", async () => {
  const notice = { board: "PHP", category: "OFO", sourceUrl };
  const { notices } = await readNotices({}, new Set(["PHP"]), now, jsonFeed({
    status: [{ board: "PHP", lastSuccess: iso(now - 2000) }],
    notices: [
      { ...notice, id: "1", title: "Operational Flow Order", lifted: false },
      { ...notice, id: "2", title: "Operational Flow Order lifted" },
      { ...notice, id: "3", title: "OFO update", lifted: true },
      { ...notice, id: "4", title: "Rescinded OFO notice", lifted: false },
    ],
  }));
  assert.deepEqual(notices.map(({ key, lifted }) => [key, lifted]), [
    ["PHP:1:Operational Flow Order", false], ["PHP:2:Operational Flow Order lifted", true],
    ["PHP:3:OFO update", true], ["PHP:4:Rescinded OFO notice", false],
  ]);
  const php = solve(corridorGraph, { ...input, origin: "waha" }).routes
    .flatMap(({ segments }) => segments).find(({ id }) => id === "php-katy-oasis");
  assert.deepEqual(php.ofos, []);
  const withNotices = solve(corridorGraph, { ...input, origin: "waha" }, notices).routes
    .flatMap(({ segments }) => segments).find(({ id }) => id === "php-katy-oasis");
  assert.deepEqual(withNotices.ofos.map(({ key }) => key), ["PHP:1:Operational Flow Order", "PHP:4:Rescinded OFO notice"]);
  const tracker = alertTracker({ log: { info() {}, warn() {} } });
  const alerts = await tracker.observe(notices, [], now);
  assert.deepEqual(alerts.map(({ id }) => id).sort(), ["ofo:PHP:1:Operational Flow Order", "ofo:PHP:4:Rescinded OFO notice"]);
});

test("feed timestamps are checked against receipt time, not request time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const next = iso(now + 1000);
  const capacity = await readCapacity({ OAC_FEED_URL: sourceUrl }, new Set(["php-katy"]), undefined, async () => {
    t.mock.timers.tick(1000);
    return Response.json({ segments: [{ edgeId: "php-katy", oac: 42, asOf: next, sourceUrl }] });
  });
  assert.equal(capacity.status, "connected");
  assert.equal(capacity.rows[0].asOf, next);

  const notice = await readNotices({ V1_NOTICE_FEED_URL: sourceUrl }, new Set(["PHP"]), undefined, async () => {
    t.mock.timers.tick(1000);
    return Response.json({
      status: [{ board: "PHP", lastSuccess: iso(now + 2000) }],
      notices: [{ id: "1", board: "PHP", title: "OFO", category: "OFO", effectiveFrom: next }],
    });
  });
  assert.equal(notice.status, "connected");
  assert.equal(notice.notices[0].upcoming, false);
});

test("Vercel uses the configured v1 feed and never falls back to the Devin preview", async () => {
  const url = "https://ebb-watch-v1.vercel.app/api/feed";
  const configured = await readNotices({ VERCEL: "1", V1_NOTICE_FEED_URL: url }, new Set(), now, async (requested) => {
    assert.equal(requested, `${url}?category=OFO`);
    return Response.json({ status: [], notices: [] });
  });
  assert.equal(configured.status, "connected");
  assert.deepEqual(await readNotices({ VERCEL: "1" }, new Set(), now, () => assert.fail("Unexpected feed request")), {
    notices: [], status: "disabled",
  });
});

test("the v1 feed is requested for OFOs only and revalidated with its ETag", async () => {
  const url = "https://ebb-watch.example/api/feed?board=PHP";
  const feed = {
    status: [{ board: "PHP", lastSuccess: iso(now - 2000) }],
    notices: [{ id: "1", board: "PHP", title: "OFO", category: "OFO", sourceUrl }],
  };
  const requests = [];
  const fetcher = async (requested, init) => {
    requests.push([requested, init.headers?.["If-None-Match"]]);
    return requests.length === 1
      ? Response.json(feed, { headers: { ETag: '"r1"' } })
      : new Response(null, { status: 304, headers: { ETag: '"r1"' } });
  };
  const first = await readNotices({ V1_NOTICE_FEED_URL: url }, new Set(["PHP"]), now, fetcher);
  const second = await readNotices({ V1_NOTICE_FEED_URL: url }, new Set(["PHP"]), now, fetcher);
  assert.deepEqual(second, first);
  assert.equal(second.status, "connected");
  assert.deepEqual(second.notices.map(({ key }) => key), ["PHP:1:OFO"]);
  assert.deepEqual(requests, [[`${url}&category=OFO`, undefined], [`${url}&category=OFO`, '"r1"']]);
});

test("v1 OFOs are scoped to corridor boards without a paging cap", async () => {
  const url = "https://ebb-watch.example/api/feed";
  await readNotices({ V1_NOTICE_FEED_URL: `${url}?limit=1&offset=25` }, new Set(["PHP", "GCX"]), now, async (requested) => {
    assert.equal(requested, `${url}?category=OFO&board=GCX&board=PHP`);
    return Response.json({ status: [], notices: [] });
  });
});

test("all five Central deadlines roll over in DST and track the intended gas day", () => {
  const next = cycleClock(new Date(now));
  assert.deepEqual(next.map(({ name }) => name), ["ID2", "Evening", "ID3", "ID1", "Timely"]);
  assert.equal(next[0].deadline, "2026-07-20T14:30:00.000-05:00");
  assert.equal(next[0].remainingMs, 90 * 60000);
  assert.equal(next[1].deadline, "2026-07-20T18:00:00.000-05:00");
  assert.deepEqual(next.map(({ gasDay }) => gasDay), ["2026-07-20", "2026-07-21", "2026-07-20", "2026-07-21", "2026-07-22"]);
  assert.equal(cycleClock(new Date("2026-03-08T02:30:00Z"))[0].deadline, "2026-03-08T10:00:00.000-05:00");
});

for (const { gasDay, priorDay, priorOffset, offset, beforeEvening, afterID3, hoursToID1 } of [
  { gasDay: "2026-03-08", priorDay: "2026-03-07", priorOffset: "-06:00", offset: "-05:00",
    beforeEvening: "2026-03-07T23:59:59.999Z", afterID3: "2026-03-08T01:00:00Z", hoursToID1: 14 },
  { gasDay: "2026-11-01", priorDay: "2026-10-31", priorOffset: "-05:00", offset: "-06:00",
    beforeEvening: "2026-10-31T22:59:59.999Z", afterID3: "2026-11-01T00:00:00Z", hoursToID1: 16 },
]) {
  test(`nomination deadlines and countdown cross the DST change for gas day ${gasDay}`, () => {
    const beforeTimely = new Date(`${priorDay}T12:59:00${priorOffset}`);
    const dayAhead = cycleClock(beforeTimely);
    assert.deepEqual(dayAhead.filter((cycle) => cycle.gasDay === gasDay).map(({ name, deadline }) => [name, deadline]), [
      ["Timely", `${priorDay}T13:00:00.000${priorOffset}`],
      ["Evening", `${priorDay}T18:00:00.000${priorOffset}`],
      ["ID1", `${gasDay}T10:00:00.000${offset}`],
    ]);
    const before = Date.parse(beforeEvening);
    const [evening] = cycleClock(new Date(before));
    assert.equal(evening.name, "Evening");
    assert.equal(evening.remainingMs, 1);
    assert.equal(cycleClock(new Date(before + 1))[0].name, "ID3");

    const intraday = cycleClock(new Date(afterID3));
    assert.equal(intraday.length, 5);
    assert.equal(intraday[0].remainingMs, hoursToID1 * 3600000);
    assert.deepEqual(intraday.filter((cycle) => cycle.gasDay === gasDay).map(({ name, deadline }) => [name, deadline]), [
      ["ID1", `${gasDay}T10:00:00.000${offset}`],
      ["ID2", `${gasDay}T14:30:00.000${offset}`],
      ["ID3", `${gasDay}T19:00:00.000${offset}`],
    ]);
  });
}

test("OFO bodies support PID filtering in the notice and recent feeds without changing webhook payloads", async () => {
  const { notices } = await readNotices({}, new Set(["PHP"]), now, jsonFeed({
    status: [{ board: "PHP", lastSuccess: iso(now) }],
    notices: [{ id: "1", board: "PHP", title: "OFO", category: "OFO", sourceUrl, body: "Locations: 40332, TPGS1120B." }],
  }));
  const pids = parsePids("40332");
  const posts = [];
  const tracker = alertTracker({
    webhookUrl: sourceUrl,
    fetcher: async (_url, options) => {
      posts.push(JSON.parse(options.body));
      return new Response(null, { status: 204 });
    },
  });
  await tracker.observe(notices, [], now);
  await tracker.deliver();
  const recent = await tracker.observe([], [], now + 1000);
  await tracker.deliver();
  assert.equal(matchesPid(notices[0], pids), true);
  assert.equal(matchesPid(recent[0], pids), true);
  assert.equal(posts.length, 1);
  assert.equal(Object.hasOwn(posts[0], "body"), false);
});

test("webhook retries failures, deduplicates OFOs and emits capacity deltas once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const posts = [];
  const tracker = alertTracker({
    webhookUrl: sourceUrl,
    fetcher: async (url, options) => {
      assert.equal(url, sourceUrl);
      assert.equal(options.method, "POST");
      posts.push(JSON.parse(options.body));
      return new Response(null, { status: posts.length === 1 ? 503 : 204 });
    },
    log: { info() {}, warn() {} },
  });
  const notice = { board: "PHP", key: "PHP:1", title: "OFO" };
  const old = { edgeId: "php-katy-oasis", oac: 60, asOf: iso(now), sourceUrl };
  const latest = { ...old, oac: 40, asOf: iso(now + 2000) };
  await tracker.observe([notice], [old], now);
  await tracker.deliver();
  t.mock.timers.tick(60_000);
  const alerts = await tracker.observe([notice], [latest], now + 2000);
  await tracker.deliver();
  await tracker.observe([notice], [old], now + 3000);
  await tracker.deliver();
  assert.deepEqual(posts.map(({ type, delta }) => [type, delta]), [["ofo", undefined], ["ofo", undefined], ["capacity", -20]]);
  assert.equal(posts[0].id, posts[1].id);
  assert.equal(alerts.length, 2);
});

test("permanent webhook rejection does not block later alerts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const posts = [];
  const statuses = [422, 429, 204, 204];
  const tracker = alertTracker({
    webhookUrl: sourceUrl,
    fetcher: async (_, options) => {
      posts.push(JSON.parse(options.body).key);
      return new Response(null, { status: statuses.shift() });
    },
    log: { info() {}, warn() {} },
  });
  const notices = ["rejected", "rate-limited", "following"].map((key) => ({ key }));
  await tracker.observe(notices, [], now);
  await tracker.deliver();
  assert.deepEqual(posts, ["rejected", "rate-limited", "following"]);
  t.mock.timers.tick(60_000);
  await tracker.observe(notices, [], now + 2000);
  await tracker.deliver();
  assert.deepEqual(posts, ["rejected", "rate-limited", "following", "rate-limited"]);
});

test("a retryable head failure lets later alerts through and backs off per alert", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const posts = [];
  const warnings = [];
  const statuses = [503, 204, 503, 204];
  const tracker = alertTracker({
    webhookUrl: sourceUrl,
    fetcher: async (_, options) => {
      posts.push(JSON.parse(options.body).id);
      return new Response(null, { status: statuses.shift() });
    },
    log: { info() {}, warn: (message) => warnings.push(message) },
  });
  await tracker.deliver();
  assert.deepEqual(posts, []);
  tracker.observe([{ key: "first" }, { key: "second" }], [], now);
  await tracker.deliver();
  assert.deepEqual(posts, ["ofo:first", "ofo:second"]);
  t.mock.timers.tick(59_999);
  await tracker.deliver();
  assert.equal(posts.length, 2);
  t.mock.timers.tick(1);
  await tracker.deliver();
  assert.equal(posts.length, 3);
  t.mock.timers.tick(119_999);
  await tracker.deliver();
  assert.equal(posts.length, 3);
  t.mock.timers.tick(1);
  await tracker.deliver();
  await tracker.deliver();
  assert.deepEqual(posts, ["ofo:first", "ofo:second", "ofo:first", "ofo:first"]);
  assert.equal(warnings.length, 2);
});

test("unconfigured webhook writes a dry-run alert without networking", async () => {
  const messages = [];
  const tracker = alertTracker({ fetcher: () => assert.fail("Unexpected network call"), log: { info: (...args) => messages.push(args), warn() {} } });
  await tracker.observe([{ key: "PHP:1", title: "OFO" }], [], now);
  await tracker.deliver();
  assert.equal(messages[0][0], "[v2 alert dry-run]");
  assert.equal(JSON.parse(messages[0][1]).id, "ofo:PHP:1");
});
