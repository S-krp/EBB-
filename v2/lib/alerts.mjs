import { isFreshCapacity, webUrl } from "./feeds.mjs";

const firstRetryMs = 60_000;
const maxRetryMs = 15 * 60_000;

/** @param {{ webhookUrl?: string; fetcher?: typeof fetch; log?: Pick<Console, "info" | "warn"> }} [options] */
export function alertTracker({ webhookUrl, fetcher = fetch, log = console } = {}) {
  const seen = new Set();
  const previous = new Map();
  const pending = new Map();
  const recent = new Map();
  const webhook = webUrl(webhookUrl);
  let delivering;

  function add(alert, body) {
    if (seen.has(alert.id)) return;
    seen.add(alert.id);
    pending.set(alert.id, { alert, retryAt: 0, retryMs: firstRetryMs });
    recent.set(alert.id, body ? { ...alert, body } : alert);
    if (recent.size > 25) recent.delete(recent.keys().next().value);
  }

  async function deliverPending() {
    const now = Date.now();
    const ready = [...pending.values()].filter(({ retryAt }) => retryAt <= now).slice(0, 25);
    for (const delivery of ready) {
      const { alert, retryMs } = delivery;
      try {
        if (!webhookUrl) log.info("[v2 alert dry-run]", JSON.stringify(alert));
        else {
          if (!webhook) throw new Error("Not an HTTP(S) URL");
          const response = await fetcher(webhook, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(alert),
            signal: AbortSignal.timeout(5_000), redirect: "error",
          });
          if (!response.ok) {
            const status = response.status;
            if (status < 400 || status >= 500 || [408, 425, 429].includes(status)) throw new Error(`HTTP ${status}`);
            log.warn(`[v2 alert] Webhook permanently rejected an alert (HTTP ${status}); discarding delivery.`);
          }
        }
        pending.delete(alert.id);
      } catch {
        pending.delete(alert.id);
        pending.set(alert.id, {
          alert, retryAt: Date.now() + retryMs, retryMs: Math.min(retryMs * 2, maxRetryMs),
        });
        log.warn("[v2 alert] Webhook delivery failed; will retry.");
      }
    }
  }

  return {
    capacityAt(now) {
      return [...previous.values()].filter(({ asOf }) => isFreshCapacity(asOf, now));
    },
    observe(notices, capacity, now) {
      const observedAt = new Date(now).toISOString();
      for (const { body, ...notice } of notices) if (!notice.lifted) add({ ...notice, id: `ofo:${notice.key}`, type: "ofo", observedAt }, body);
      for (const row of capacity) {
        const prior = previous.get(row.edgeId);
        if (prior && row.asOf <= prior.asOf) continue;
        if (prior && row.oac !== prior.oac) {
          const delta = row.oac - prior.oac;
          add({
            id: `oac:${row.edgeId}:${row.asOf}`, type: "capacity", edgeId: row.edgeId, delta,
            title: `${row.edgeId} OAC ${delta > 0 ? "+" : ""}${delta} Dth/day`,
            before: prior.oac, after: row.oac, sourceUrl: row.sourceUrl, observedAt,
          });
        }
        previous.set(row.edgeId, row);
      }
      return [...recent.values()].reverse();
    },
    deliver() {
      delivering ??= Promise.resolve().then(deliverPending).finally(() => { delivering = undefined; });
      return delivering;
    },
  };
}
