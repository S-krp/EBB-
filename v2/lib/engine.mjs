import { alertTracker } from "./alerts.mjs";
import { readCapacity, readNotices } from "./feeds.mjs";
import { withCapacity } from "./graph.mjs";
import { graphStore } from "./neo4j.mjs";
import { snapshotMaxAgeMs as interval } from "./snapshot-poll.mjs";

const key = Symbol.for("ebb-permian-v2-engine");

export function engine() {
  if (globalThis[key]) return globalThis[key];
  const store = graphStore();
  const tracker = alertTracker({ webhookUrl: process.env.ALERT_WEBHOOK_URL });
  let snapshot;
  let refreshing;
  let delivery;
  let timer;

  async function refresh() {
    const graph = await store.read();
    const [ofo, oac] = await Promise.all([
      readNotices(process.env, new Set(graph.edges.map(({ board }) => board).filter(Boolean)))
        .catch(() => ({ notices: [], status: "unavailable" })),
      readCapacity(process.env, new Set(graph.edges.map(({ id }) => id)))
        .catch(() => ({ rows: [], status: "unavailable" })),
    ]);
    const now = Date.now();
    const alerts = tracker.observe(ofo.notices, oac.rows, now);
    snapshot = {
      graph: withCapacity(graph, tracker.capacityAt(now)), notices: ofo.notices, alerts,
      feeds: { ofo: ofo.status, oac: oac.status, missedBoards: "missed" in ofo ? ofo.missed ?? [] : [] },
      asOf: new Date(now).toISOString(), backend: store.name,
    };
    delivery ??= tracker.deliver()
      .catch(() => console.warn("[v2 alert] Delivery pass failed."))
      .finally(() => { delivery = undefined; });
    return snapshot;
  }

  function update() {
    refreshing ??= refresh().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  globalThis[key] = {
    read() {
      return snapshot && Date.now() - Date.parse(snapshot.asOf) < interval ? snapshot : update();
    },
    delivery() {
      return delivery ?? Promise.resolve();
    },
    start() {
      if (timer) return;
      const run = () => update().catch(() => console.warn("[v2 engine] Graph refresh failed."));
      void run();
      timer = setInterval(run, interval);
      timer.unref();
    },
  };
  return globalThis[key];
}
