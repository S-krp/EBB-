import { statusCacheSeconds, type FeedStatus, type Snapshot } from "./model";

type NoticeFeed = { notices: Snapshot["notices"]; noticesRevision: string; etag: string | null };

export function createFeedRefresh(setSnapshot: (snapshot: Snapshot) => void, setFeedError: (error: string) => void) {
  let requested = 0;
  let applied = 0;
  let cached: NoticeFeed | undefined;
  let freshUntil = 0;
  const pending = new Map<string, Promise<NoticeFeed>>();

  function loadNotices(revision: string) {
    if (cached?.noticesRevision === revision) return cached;
    const existing = pending.get(revision);
    if (existing) return existing;
    const previous = cached;
    const request = (async () => {
      const options: RequestInit = {
        cache: "no-store",
        ...(previous?.etag ? { headers: { "If-None-Match": previous.etag } } : {}),
      };
      const response = await fetch("/api/feed?view=notices", options);
      if (response.status === 304 && previous) return previous;
      if (!response.ok) throw new Error();
      const data = await response.json() as Omit<NoticeFeed, "etag">;
      return { ...data, etag: response.headers.get("etag") };
    })().finally(() => pending.delete(revision));
    pending.set(revision, request);
    return request;
  }

  return async ({ fresh = false } = {}) => {
    const requestId = ++requested;
    if (fresh) freshUntil = Date.now() + statusCacheSeconds * 1_000;
    try {
      const response = Date.now() < freshUntil
        ? await fetch("/api/status?fresh=1", { cache: "no-store" })
        : await fetch("/api/status");
      if (!response.ok) throw new Error();
      const { status, nextSweep, noticesRevision } = await response.json() as FeedStatus;
      if (requestId < applied) return;
      const notices = await loadNotices(noticesRevision);
      if (requestId < applied) return;
      applied = requestId;
      cached = notices;
      setSnapshot({ status, nextSweep, notices: notices.notices });
      setFeedError("");
    } catch {
      if (requestId < applied) return;
      applied = requestId;
      setFeedError("Could not load the notice feed. Retrying automatically.");
    }
  };
}
