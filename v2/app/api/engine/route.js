import nextServer from "next/server.js";
import { cycleClock } from "../../../lib/cycles.mjs";
import { engine } from "../../../lib/engine.mjs";
import { solve } from "../../../lib/solver.mjs";

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    const current = engine();
    const snapshot = await current.read();
    const delivery = current.delivery();
    nextServer.after(() => delivery);
    return Response.json({ ...snapshot, cycles: cycleClock() }, { headers });
  } catch {
    return Response.json({ error: "The corridor graph is unavailable. Check the server graph configuration." }, { status: 503, headers });
  }
}

export async function POST(request) {
  let input;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Invalid solver request." }, { status: 400, headers });
  }
  try {
    const current = engine();
    const snapshot = await current.read();
    const delivery = current.delivery();
    nextServer.after(() => delivery);
    const now = new Date();
    const notices = snapshot.notices
      .filter(({ effectiveThrough }) => !(Date.parse(effectiveThrough) < now.getTime()))
      .map((notice) => ({ ...notice, upcoming: Date.parse(notice.effectiveFrom) > now.getTime() }));
    return Response.json({
      ...snapshot, cycles: cycleClock(now),
      result: solve(snapshot.graph, input, notices),
    }, { headers });
  } catch (error) {
    const invalid = error instanceof RangeError;
    return Response.json({ error: invalid ? error.message : "Could not solve with the current corridor graph." },
      { status: invalid ? 400 : 503, headers });
  }
}
