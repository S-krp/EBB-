import assert from "node:assert/strict";
import test from "node:test";
import { nextPollDelay, resumeDelay, retryDelayMs, snapshotMaxAgeMs, snapshotTag } from "../lib/snapshot-poll.mjs";

test("the dashboard polls once the server snapshot is due to refresh, not on a fixed 30s timer", () => {
  const asOf = "2026-10-31T22:55:00.000Z";
  const at = (ms) => Date.parse(asOf) + ms;
  assert.equal(nextPollDelay(asOf, at(0)), snapshotMaxAgeMs);
  assert.equal(nextPollDelay(asOf, at(20_000)), 41_000);
  assert.equal(nextPollDelay(asOf, at(70_000)), 5_000);
  assert.equal(nextPollDelay(asOf, at(-120_000)), snapshotMaxAgeMs);
  assert.equal(nextPollDelay("not a date", at(0)), retryDelayMs);
});

test("snapshot tags change with each refresh", () => {
  const tag = snapshotTag({ asOf: "2026-10-31T22:55:00.000Z", backend: "Public-source baseline" });
  assert.match(tag, /^W\/".+"$/);
  assert.notEqual(tag, snapshotTag({ asOf: "2026-10-31T22:56:00.000Z", backend: "Public-source baseline" }));
});

test("a tab returning from the background polls at once only when its snapshot is overdue", () => {
  const asOf = "2026-10-31T22:55:00.000Z";
  const at = (ms) => Date.parse(asOf) + ms;
  assert.equal(resumeDelay(asOf, at(72_700)), 0);
  assert.equal(resumeDelay(asOf, at(60_000)), 0);
  assert.equal(resumeDelay(asOf, at(20_000)), 41_000);
});
