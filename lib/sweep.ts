import { randomUUID } from "node:crypto";
import { claimSweep, recordScheduledSweep, recordSweepFinish, releaseSweep, reserveScheduledSweepAttempt, saveBoard, scheduledSweepCompleted, sweepCooldownSeconds } from "./db";
import { boardIds, type BoardStatus, type Notice } from "./model";
import { normalize } from "./normalize";
import { scrapeBoard } from "./scrapers";

export class SweepCooldown extends Error {
  constructor(readonly retryAfter: number) {
    super(`Please wait ${retryAfter} seconds before starting another sweep.`);
  }
}

type SweepResult = { status: BoardStatus[]; timedOut?: true } | { skipped: "running" | "completed" | "retry-exhausted" };

const maxSweepTimeoutMs = 270_000;

function sweepTimeoutMs() {
  const configured = Number(process.env.SWEEP_TIMEOUT_MS);
  return Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, maxSweepTimeoutMs) : maxSweepTimeoutMs;
}

export async function sweep({ manual = false, slot }: { manual?: boolean; slot?: string } = {}): Promise<SweepResult> {
  const owner = randomUUID();
  const timeout = sweepTimeoutMs();
  const deadline = performance.now() + timeout;
  const controller = new AbortController();
  const { signal } = controller;
  const timeoutError = new Error("Sweep time limit exceeded.");
  const expire = () => controller.abort(timeoutError);
  const timer = setTimeout(expire, timeout);
  function expired() {
    if (!signal.aborted && performance.now() >= deadline) expire();
    return signal.aborted;
  }
  let claimed = false;
  let started = false;
  try {
    claimed = await claimSweep(owner);
    if (!claimed) return { skipped: "running" };
    if (slot) {
      if (await scheduledSweepCompleted(slot)) return { skipped: "completed" };
      if (!await reserveScheduledSweepAttempt(slot)) return { skipped: "retry-exhausted" };
    }
    if (manual) {
      const retriesIn = await sweepCooldownSeconds();
      if (retriesIn) throw new SweepCooldown(retriesIn);
    }
    started = true;
    const lastAttempt = new Date().toISOString();
    const runs = await Promise.allSettled(boardIds.map(async (board) => {
      const timedOut = { board, count: 0, lastAttempt, lastSuccess: null, error: timeoutError.message };
      if (expired()) return timedOut;
      const unique = new Map<string, Notice>();
      const result = await scrapeBoard(board, { signal, expired }).catch((error: unknown) => ({
        notices: [], errors: [error instanceof Error ? error.message : String(error)],
      }));
      for (const raw of result.notices) {
        if (expired()) return timedOut;
        if (!raw.title || !raw.id) {
          result.errors.push("Invalid notice metadata");
          continue;
        }
        const notice = normalize(raw);
        const key = JSON.stringify([notice.pipeline, notice.id]);
        const existing = unique.get(key);
        if (!existing || (!existing.critical && notice.critical) || (existing.category === "Non-Critical" && notice.category === "Maintenance")) {
          unique.set(key, notice);
        }
      }
      const error = result.errors.length
        ? result.errors.slice(0, 3).join("; ") + (result.errors.length > 3 ? ` (+${result.errors.length - 3} more)` : "")
        : null;
      const status = { board, count: unique.size, lastAttempt, lastSuccess: error ? null : new Date().toISOString(), error };
      if (expired()) return timedOut;
      await saveBoard([...unique.values()], status);
      return status;
    }));
    const errors = runs.filter((result) => result.status === "rejected");
    if (errors.length) throw new AggregateError(errors.map(({ reason }) => reason), "Could not save board sweep results");
    const timedOut = expired();
    const status = runs.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    if (slot && !timedOut && status.some((board) => board.error === null)) await recordScheduledSweep(slot);
    return timedOut ? { status, timedOut: true } : { status };
  } finally {
    clearTimeout(timer);
    try {
      if (started) await recordSweepFinish();
    } finally {
      if (claimed) await releaseSweep(owner);
    }
  }
}
