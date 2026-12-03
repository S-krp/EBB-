import { createHash } from "node:crypto";
import type { BoardStatus } from "./model";
import { noticeSearchTerms, readNoticeFilters } from "./notice-filters";

const defaultLimit = 25;
const maxLimit = 100;
const maxSearchLength = 200;
const maxSearchTerms = 8;

export class InvalidFeedPage extends Error {}

function pageNumber(params: URLSearchParams, key: string, fallback: number, min: number, max: number) {
  const value = params.get(key);
  if (value === null) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new InvalidFeedPage(`${key} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

export function readFeedQuery(params: URLSearchParams) {
  const { query, pidQuery, criticalOnly, range } = readNoticeFilters(params);
  const boards = [...new Set(params.getAll("board"))].sort();
  const categories = [...new Set(params.getAll("category"))].sort();
  const page = params.has("limit") || params.has("offset") ? {
    limit: pageNumber(params, "limit", defaultLimit, 1, maxLimit),
    offset: pageNumber(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER - maxLimit),
  } : null;
  const terms = noticeSearchTerms(query.slice(0, maxSearchLength)).slice(0, maxSearchTerms);
  return { boards, categories, terms, pidQuery, criticalOnly, range, page };
}

export type FeedQuery = ReturnType<typeof readFeedQuery>;

export function feedEtag(revision: string, status: BoardStatus[], nextSweep: string, query: FeedQuery) {
  const digest = createHash("sha256").update(JSON.stringify([revision, status, nextSweep, query])).digest("base64url");
  return `"${digest.slice(0, 27)}"`;
}

export function etagMatches(header: string | null, etag: string) {
  if (!header) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}
