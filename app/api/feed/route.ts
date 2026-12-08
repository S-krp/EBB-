import { readFeedVersion, readNotices, readNoticesRevision } from "../../../lib/db";
import { etagMatches, feedEtag, filterFeed, readFeedQuery } from "../../../lib/feed";
import { isLifted } from "../../../lib/notice-status";
import { nextSweep } from "../../../lib/schedule";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const query = readFeedQuery(params);
    const noticesOnly = params.get("view") === "notices";
    const { revision, status } = noticesOnly ? { revision: await readNoticesRevision(), status: [] } : await readFeedVersion();
    const next = noticesOnly ? "" : nextSweep();
    const headers = { "Cache-Control": "no-cache", ETag: feedEtag(revision, status, next, query) };
    if (etagMatches(request.headers.get("if-none-match"), headers.ETag)) return new Response(null, { status: 304, headers });
    // Formatting can dwarf the searchable body; fetch it only for the open drawer.
    const notices = filterFeed(await readNotices(revision, { includeBodyBlocks: false }), query)
      .map((notice) => ({ ...notice, lifted: isLifted(notice) }));
    return Response.json(noticesOnly ? { notices, noticesRevision: revision } : { notices, status, nextSweep: next }, { headers });
  } catch (error) {
    console.error("Could not read EBB feed", error);
    return Response.json({ error: "Could not load the notice database." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
