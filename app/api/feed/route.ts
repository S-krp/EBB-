import { readFeedVersion, readNoticeFeed } from "../../../lib/db";
import { etagMatches, feedEtag, InvalidFeedQuery, readFeedQuery } from "../../../lib/feed";
import { isLifted } from "../../../lib/notice-status";
import { nextSweep } from "../../../lib/schedule";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const query = readFeedQuery(new URL(request.url).searchParams);
    const { revision, status } = await readFeedVersion();
    const next = nextSweep();
    const headers = { "Cache-Control": "no-cache", ETag: feedEtag(revision, status, next, query) };
    if (etagMatches(request.headers.get("if-none-match"), headers.ETag)) return new Response(null, { status: 304, headers });
    const feed = await readNoticeFeed(revision, query);
    const notices = feed.notices.map((notice) => ({ ...notice, lifted: isLifted(notice) }));
    return Response.json({ ...feed, notices, status, nextSweep: next }, { headers });
  } catch (error) {
    if (error instanceof InvalidFeedQuery) {
      return Response.json({ error: error.message }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    console.error("Could not read EBB feed", error);
    return Response.json({ error: "Could not load the notice database." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
