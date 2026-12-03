import { timingSafeEqual } from "node:crypto";
import { sweep, SweepCooldown } from "../../../lib/sweep";

export const maxDuration = 300;

export async function POST(request: Request) {
  if (request.headers.get("sec-fetch-site") === "cross-site") return Response.json({ error: "Forbidden." }, { status: 403 });
  const secret = process.env.MANUAL_SWEEP_SECRET;
  if (!secret) return Response.json({ error: "Manual sweeps are not configured." }, { status: 503 });
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const expected = Buffer.from(secret);
  const provided = Buffer.from(token ?? "");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return Response.json({ error: "Invalid manual sweep token." }, { status: 401 });
  }
  try {
    const result = await sweep({ manual: true });
    return "status" in result ? Response.json(result) : Response.json({ error: "A sweep is already running." }, { status: 409 });
  } catch (error) {
    if (error instanceof SweepCooldown) {
      return Response.json({ error: error.message }, { status: 429, headers: { "Retry-After": String(error.retryAfter) } });
    }
    console.error("Manual EBB sweep failed", error);
    return Response.json({ error: "Could not complete the sweep." }, { status: 503 });
  }
}
