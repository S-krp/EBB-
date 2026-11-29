import cron from "node-cron";
import { centralZone } from "./normalize";
import { cronExpression, scheduledSweepSlot } from "./schedule";
import { sweep } from "./sweep";

const runtime = globalThis as typeof globalThis & { ebbWorker?: ReturnType<typeof cron.schedule> };

export function startWorker() {
  runtime.ebbWorker ??= cron.schedule(cronExpression, async ({ date }) => {
    const slot = scheduledSweepSlot(date);
    if (!slot) return;
    try {
      await sweep({ slot });
    } catch (error) {
      console.error("Scheduled EBB sweep failed", error);
    }
  }, { timezone: centralZone, noOverlap: true });
}
