import assert from "node:assert/strict";
import { test } from "node:test";
import { httpNoticeUrl } from "../lib/notice-url";

test("allows only absolute HTTP(S) URLs without a board base", () => {
  assert.equal(httpNoticeUrl("http://example.org/notice")?.href, "http://example.org/notice");
  assert.equal(httpNoticeUrl("https://example.org/notice")?.href, "https://example.org/notice");
  for (const value of ["data:text/plain,notice", "mailto:board@example.org", "ftp://example.org/notice", "//example.org/notice", "/notice", "https://[", " "]) {
    assert.equal(httpNoticeUrl(value), undefined, value);
  }
});
