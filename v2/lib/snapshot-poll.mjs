export const snapshotMaxAgeMs = 60_000;
const minDelayMs = 5_000;
const retryDelayMs = 30_000;

export const snapshotTag = ({ asOf, backend }) => `W/"${backend}:${asOf}"`;

/** Delay until the server's snapshot is due to be replaced, so polls do not re-fetch an unchanged snapshot. */
export function nextPollDelay(asOf, now = Date.now()) {
  const due = Date.parse(asOf) + snapshotMaxAgeMs - now;
  if (!Number.isFinite(due)) return retryDelayMs;
  return Math.min(snapshotMaxAgeMs, Math.max(minDelayMs, due + 1_000));
}

/** Delay before polling when a hidden tab becomes visible again: immediately if the snapshot is already due. */
export function resumeDelay(asOf, now = Date.now()) {
  return Date.parse(asOf) + snapshotMaxAgeMs <= now ? 0 : nextPollDelay(asOf, now);
}

export { retryDelayMs };
