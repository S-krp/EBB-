import { readFeedVersion } from "../../../lib/db";
import { statusCacheSeconds, type FeedStatus } from "../../../lib/model";
import { nextSweep } from "../../../lib/schedule";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { revision, status } = await readFeedVersion();
    const body: FeedStatus = { status, noticesRevision: revision, nextSweep: nextSweep() };
    const fresh = new URL(request.url).searchParams.has("fresh");
    const headers = new Headers({ "Cache-Control": fresh ? "no-store" : "max-age=0, must-revalidate" });
    if (!fresh) headers.set("Vercel-CDN-Cache-Control", `public, s-maxage=${statusCacheSeconds}`);
    return Response.json(body, { headers });
  } catch (error) {
    console.error("Could not read EBB status", error);
    return Response.json({ error: "Could not load the notice database." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
