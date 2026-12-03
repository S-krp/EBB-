import { DateTime } from "luxon";
import { centralZone } from "./normalize";

export const sweepHours = [9, 13, 18, 22];
export const cronExpression = `0,20,40 ${sweepHours.join(",")} * * *`;
export const sweepCatchUpMinutes = 210;

function atHour(day: DateTime, hour: number) {
  return day.set({ hour, minute: 0, second: 0, millisecond: 0 });
}

export function nextSweep(now = new Date()) {
  const local = DateTime.fromJSDate(now, { zone: centralZone });
  for (const hour of sweepHours) {
    const slot = atHour(local, hour);
    if (slot > local) return slot.toUTC().toISO()!;
  }
  return atHour(local.plus({ days: 1 }), sweepHours[0]).toUTC().toISO()!;
}

export function isScheduledHour(now = new Date()) {
  return sweepHours.includes(DateTime.fromJSDate(now, { zone: centralZone }).hour);
}

export function scheduledSweepSlot(now = new Date()) {
  const local = DateTime.fromJSDate(now, { zone: centralZone });
  const hour = sweepHours.findLast((hour) => hour <= local.hour);
  const slot = hour === undefined ? atHour(local.minus({ days: 1 }), sweepHours.at(-1)!) : atHour(local, hour);
  return local.diff(slot, "minutes").minutes < sweepCatchUpMinutes ? slot.toUTC().toISO() : null;
}
