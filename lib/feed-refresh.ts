import type { Snapshot } from "./model";
import { writeNoticeFilters, type NoticeFilters } from "./notice-filters";

export type DashboardFeed = Snapshot & {
  paging: { limit: number; offset: number; total: number; nextOffset: number | null };
  counts: { total: number; critical: number; ofos: number };
};

export function pagedFeedUrl(filters: NoticeFilters, limit: number, offset: number) {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  writeNoticeFilters(params, filters);
  params.delete("pipeline");
  params.delete("type");
  for (const board of filters.pipelines) params.append("board", board);
  for (const category of filters.types) params.append("category", category);
  return `/api/feed?${params}`;
}

export function createFeedRefresh<T extends Snapshot = Snapshot>(
  setSnapshot: (snapshot: T) => void,
  setFeedError: (error: string) => void,
  url = "/api/feed",
) {
  let requested = 0;
  let applied = 0;
  let appliedEtag: string | null = null;

  return async (signal?: AbortSignal) => {
    const requestId = ++requested;
    let snapshot: T | null = null;
    let etag: string | null = null;
    let unchanged = false;
    try {
      const response = await fetch(url, { cache: "no-cache", signal });
      if (response.ok) {
        etag = response.headers.get("etag");
        unchanged = !!etag && etag === appliedEtag;
        if (!unchanged) snapshot = await response.json() as T;
      } else if (response.status === 304 && appliedEtag) unchanged = true;
    } catch {
      snapshot = null;
    }
    if (signal?.aborted || requestId < applied) return;
    applied = requestId;
    if (snapshot) {
      appliedEtag = etag;
      setSnapshot(snapshot);
    }
    setFeedError(snapshot || unchanged ? "" : "Could not load the notice feed. Retrying automatically.");
  };
}
