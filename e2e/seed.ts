import { rmSync } from "node:fs";
import { saveBoard } from "../lib/db";
import { boards, type BoardId, type RawNotice } from "../lib/model";
import { normalize } from "../lib/normalize";

const path = process.env.SQLITE_PATH;
if (!path || process.env.DATABASE_URL || process.env.POSTGRES_URL) throw new Error("The e2e seed only writes to a SQLITE_PATH database");
rmSync(path, { force: true });
for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });

const now = new Date();
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
const notice = (board: BoardId, id: string, title: string, body: string, critical: boolean, hours: number): RawNotice => ({
  board, id, pipeline: boards[board].name, title, sourceType: "Notice", critical,
  postedAt: hoursAgo(hours), effectiveFrom: hoursAgo(hours), effectiveThrough: null,
  sourceUrl: "https://example.com/notice", body,
});

const seeded: [BoardId, RawNotice[]][] = [
  ["EPNG", [
    notice("EPNG", "e2e-ofo", "Operational Flow Order for the Permian area", "An operational flow order is in effect with a 5% imbalance tolerance.", true, 2),
    ...Array.from({ length: 24 }, (_, index) =>
      notice("EPNG", `e2e-${index}`, `Pipeline update ${index + 1}`, "Routine notice", false, index + 5)),
  ]],
  ["TW", [notice("TW", "e2e-maint", "Planned maintenance at Station 9", "Station 9 compressor maintenance will reduce capacity through Friday.", false, 4)]],
];
async function seed() {
  for (const [board, raw] of seeded) {
    await saveBoard(raw.map(normalize), { board, count: raw.length, lastAttempt: now.toISOString(), lastSuccess: now.toISOString(), error: null });
  }
}

seed().catch((error) => {
  console.error(error);
  process.exit(1);
});
