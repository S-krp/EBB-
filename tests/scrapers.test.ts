import assert from "node:assert/strict";
import { test } from "node:test";
import { scrapeBoard } from "../lib/scrapers";

test("keeps embedded document titles out of Kinder Morgan notice bodies", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("NoticeDetail.aspx")) return new Response(`<span id="body_Label12">
      <html><head><title>Pipeline Conditions</title></head><body><p>Current pipeline conditions.</p></body></html>
    </span>`);
    const row = url.includes("type=C")
      ? '<tr data-rowkey="[123]"><td><div><table><tbody><tr><td>Pipeline Conditions</td><td></td><td></td><td></td><td></td><td>123</td><td>Pipeline Conditions</td></tr></tbody></table></div></td></tr>'
      : '<tr data-rowkey="[null]"><td>No record(s) were found matching your query</td></tr>';
    return new Response(`<div id="board_DGNotices"><table><tbody>${row}</tbody></table></div>`);
  });
  const result = await scrapeBoard("NGPL");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.notices.map((notice) => notice.body), ["Current pipeline conditions."]);
});

test("links LINK notices using the portal route code rather than the listing abbreviation", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("notices-listings")) return Response.json({
      pipelines: [{ pipelineCode: "AGT", pipelineName: "Algonquin", notices: [{ noticeId: "123" }] }],
    });
    assert.match(url, /businessUnit=AGT/);
    return Response.json({ Notices: { Notice: { "@Noticeid": "123", NoticeTitle: "Pipeline conditions" } } });
  });
  const result = await scrapeBoard("LINK");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices[0].sourceUrl, "https://infopost.enbridge.com/noticedetails/AG/CRI/123");
});

test("retries a LINK pipeline response that times out once", async (t) => {
  let pipelineCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("notices-listings")) return Response.json({
      pipelines: [{ pipelineCode: "TE", pipelineName: "Texas Eastern", notices: [{ noticeId: "1" }] }],
    });
    if (++pipelineCalls === 1) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return Response.json({ Notices: { Notice: { "@Noticeid": "1", NoticeTitle: "TE Pipeline Conditions" } } });
  });
  const result = await scrapeBoard("LINK");
  assert.deepEqual(result.errors, []);
  assert.equal(pipelineCalls, 2);
  assert.deepEqual(result.notices.map((notice) => notice.title), ["TE Pipeline Conditions"]);
});

test("omits LINK's default 90-day posting expiry but preserves actual end times", async (t) => {
  const record = {
    NoticeTitle: "TE Operational Flow Order -- EFF 11/25",
    NoticeTypeDescr: "Operational Flow Order",
    PostedDate: "11/24/2026", PostedTime: "07:47:02 AM",
    NoticeEffFromDate: "11/25/2026", NoticeEffFromTime: "09:00:00 AM",
    NoticeEffThruDate: "02/22/2027", NoticeEffThruTime: "07:55:00 AM",
    PostEffFromDate: "11/24/2026", PostEffFromTime: "07:55:00 AM",
    PostEffThruDate: "02/22/2027", PostEffThruTime: "07:55:00 AM",
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("notices-listings")) return Response.json({
      pipelines: [{ pipelineCode: "TE", pipelineName: "Texas Eastern", notices: [{ noticeId: "1" }, { noticeId: "2" }, { noticeId: "3" }] }],
    });
    return Response.json({ Notices: { Notice: [
      { ...record, "@Noticeid": "1", NoticeText: { rawText: "This OFO will remain in effect until further notice." } },
      { ...record, "@Noticeid": "2", NoticeEffThruDate: "11/26/2026", NoticeEffThruTime: "09:00:00 AM" },
      { ...record, "@Noticeid": "3", PostEffFromTime: "08:55:00 AM" },
    ] } });
  });
  const result = await scrapeBoard("LINK");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.notices.map((notice) => notice.effectiveThrough), [
    null, "2026-11-26T15:00:00.000Z", "2027-02-22T13:55:00.000Z",
  ]);
});

test("reads Transwestern outage details when the notice label contains volume guidance", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/show/")) return new Response(`<div class="modal-body"><table>
      <tr><td><p>Notice Text:</p><p>Nominated Volume Affected</p></td>
      <td>Compressor station maintenance.<br>Capacity will be reduced.</td></tr>
    </table></div>`);
    const rows = url.includes("planned-service-outage") ? `<tr><td class="noticeId">
      <a href="/ipost/notice/show/123?asset=TW">123</a></td><td class="subject">Planned work</td>
      <td class="endDate">Dec 31 2999 12:00PM</td>
    </tr>` : "";
    return new Response(`<table><thead><tr><th class="noticeId">Notice ID</th></tr></thead><tbody>${rows}</tbody></table>`);
  });
  const result = await scrapeBoard("TW");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].body, "Compressor station maintenance.\nCapacity will be reduced.");
  assert.equal(result.notices[0].sourceType, "Planned service outage");
  assert.equal(result.notices[0].effectiveThrough, null);
});

test("reads Transwestern capacity constraint details when the notice text cell is empty", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/show/")) return new Response(`<div class="modal-body"><table>
      <tr><td>Notice Text:</td><td></td></tr>
      <tr><td>Reason:</td><td>Exceeds Operating Capacity - Delivery Location</td></tr>
      <tr><td>Location:</td><td>M/L THOREAU WEST SYSTEM</td></tr>
    </table></div>`);
    const rows = url.includes("/non-critical?") ? `<tr><td class="noticeId">
      <a href="/ipost/notice/show/122163?asset=TW">122163</a></td><td class="subject">M/L THOREAU WEST SYSTEM</td>
      <td class="type">Capacity Constraint</td>
    </tr>` : "";
    return new Response(`<table><thead><tr><th class="noticeId">Notice ID</th></tr></thead><tbody>${rows}</tbody></table>`);
  });
  const result = await scrapeBoard("TW");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].body, "Reason: Exceeds Operating Capacity - Delivery Location\nLocation: M/L THOREAU WEST SYSTEM");
});

test("treats a Transwestern section with no notices as empty rather than missing", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/show/")) return new Response(`<div class="modal-body"><table>
      <tr><td>Notice Text:</td><td>Scheduled maintenance.</td></tr>
    </table></div>`);
    if (url.includes("/critical?")) return new Response(`<div id="criticalTable">
      <table class="table footable" data-page-size="0"><tr><td align="center">No Data to Display</td></tr>
      <tfoot class="hide-if-no-paging"><tr><td colspan="7"><nav><ul class="pagination"></ul></nav></td></tr></tfoot></table>
    </div>`);
    return new Response(`<table><thead><tr><th class="noticeId">Notice ID</th></tr></thead><tbody><tr><td class="noticeId">
      <a href="/ipost/notice/show/7?asset=TW">7</a></td><td class="subject">Maintenance</td>
    </tr></tbody></table>`);
  });
  const result = await scrapeBoard("TW");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices.length, 2);
});

test("still reports a missing Transwestern notice table when the page has neither notices nor an empty state", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<html><body><p>Service unavailable</p></body></html>"));
  const result = await scrapeBoard("TW");
  assert.equal(result.errors.length, 3);
  assert.match(result.errors[0], /^critical: Transwestern notice table not found$/);
});

test("reads Oasis Pipeline notices from its own Energy Transfer iPost asset", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.match(url, /asset=OPL/);
    if (url.includes("/show/")) return new Response(`<div class="modal-body"><table>
      <tr><td>Notice Text:</td><td>Waha header maintenance.</td></tr>
    </table></div>`);
    const rows = url.includes("/critical?") ? `<tr><td class="noticeId">
      <a href="/ipost/notice/show/55?asset=OPL">55</a></td><td class="subject">Waha maintenance</td>
    </tr>` : "";
    return new Response(`<table><thead><tr><th class="noticeId">Notice ID</th></tr></thead><tbody>${rows}</tbody></table>`);
  });
  const result = await scrapeBoard("OPL");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.notices.map(({ board, pipeline, body, critical, sourceUrl }) => ({ board, pipeline, body, critical, sourceUrl })), [{
    board: "OPL", pipeline: "Oasis Pipeline", body: "Waha header maintenance.", critical: true,
    sourceUrl: "https://twtransfer.energytransfer.com/ipost/notice/show/55?asset=OPL",
  }]);
});

test("names Oasis in its missing-table errors", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<html><body><p>Service unavailable</p></body></html>"));
  const result = await scrapeBoard("OPL");
  assert.match(result.errors[0], /^critical: Oasis notice table not found$/);
});

test("does not fetch invalid Energy Transfer notice links", async (t) => {
  const valid = "https://twtransfer.energytransfer.com/ipost/notice/show/5?asset=TW";
  const listings = ["critical", "non-critical", "planned-service-outage"].map((section) =>
    `https://twtransfer.energytransfer.com/ipost/notice/${section}?asset=TW`);
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === valid) {
      assert.equal(options.redirect, "error");
      return new Response('<div class="modal-body"><table><tr><td>Notice Text:</td><td>Maintenance.</td></tr></table></div>');
    }
    const rows = url === listings[0] ? [
      'href="mailto:board@example.org"', 'href="//other.example/detail"', 'href="https://["', "", 'href="  "',
      'href="/ipost/notice/show/5?asset=TW"',
    ].map((attrs, i) => `<tr><td class="noticeId"><a ${attrs}>${i}</a></td><td class="subject">Maintenance</td></tr>`).join("") : "";
    return new Response(`<table><thead><tr><th class="noticeId">Notice ID</th></tr></thead><tbody>${rows}</tbody></table>`);
  });
  const { notices, errors } = await scrapeBoard("TW");
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), [listings[0], valid, ...listings.slice(1)]);
  assert.deepEqual(notices.map(({ sourceUrl }) => sourceUrl), [valid]);
  assert.deepEqual(errors.sort(), ["0", "1", "2", "3", "4"].map((id) => `${id}: Invalid notice URL`));
});

test("falls back to the Carlsbad category when the board has no subtype", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const critical = (options.body as URLSearchParams).get("CriticalNoticeCode");
    const Data = critical === "N" ? [{
      NoticeId: 123, NoticeSubject: "Board update", NoticeSubType: null, NoticeCategoryDesc: "OTHER",
      NoticeText: "Published body", ActionURL: "https://web-prd.myquorumcloud.com/WWMPA1IPWS/NoticePosting?NoticeId=123",
    }] : [];
    return Response.json({ Data, Total: Data.length });
  });
  const result = await scrapeBoard("CG");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].sourceType, "OTHER");
  assert.equal(result.notices[0].sourceUrl, "https://web-prd.myquorumcloud.com/WWMPA1IPWS/NoticePosting?NoticeId=123");
});

test("keeps Carlsbad notice bodies when rejecting invalid source links", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const critical = (options.body as URLSearchParams).get("CriticalNoticeCode");
    const Data = critical === "Y" ? ["https://other.example/detail", "data:text/plain,notice", null, "NoticePosting?NoticeId=3"]
      .map((ActionURL, NoticeId) => ({ NoticeId, NoticeSubject: "Board update", NoticeText: "Published body", ActionURL })) : [];
    return Response.json({ Data, Total: Data.length });
  });
  const { notices, errors } = await scrapeBoard("CG");
  assert.deepEqual(errors, []);
  assert.deepEqual(notices.map(({ body, sourceUrl }) => [body, sourceUrl]), [
    ["Published body", ""], ["Published body", ""], ["Published body", ""],
    ["Published body", "https://web-prd.myquorumcloud.com/WWMPA1IPWS/NoticePosting?NoticeId=3"],
  ]);
});

test("reads Northern Natural listings and notice bodies from the public notice API", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const notice = { noticeId: "123", noticeType: "Force Majeure", subject: "Carlton area", postDateTime: "11/23/2026 01:10 PM", effectiveDateTime: "11/23/2026 01:10 PM", endDateTime: "12/31/2026 08:59 AM" };
    if (url.endsWith("/notices/critical")) return Response.json({ data: { success: true, data: [notice] } });
    if (url.endsWith("/notices/non-critical")) return Response.json({ data: { success: true, data: [] } });
    assert.match(url, /\/notices\/123$/);
    return Response.json({ data: { success: true, data: [{ ...notice, noticeHtml: "", noticePointsHtml: "<table><tr><td>388</td><td>GRLKS/NNG CARLTON</td></tr></table>" }] } });
  });
  const result = await scrapeBoard("NNG");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].critical, true);
  assert.match(result.notices[0].body, /388.*GRLKS\/NNG CARLTON/s);
  assert.equal(result.notices[0].postedAt, "2026-11-23T19:10:00.000Z");
  assert.equal(result.notices[0].sourceUrl, "https://www.northernnaturalgas.com/notice-detail/?noticeId=123");
});

test("queries each WhiteWater board by its own Quorum TSP number", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    const Data = url.includes("CriticalNoticeCode") || urls.length > 1 ? [] : [{
      NoticeId: 7, NoticeSubject: "Maintenance", NoticeSubType: null, NoticeCategoryDesc: "Planned Service Outage",
      NoticeText: "Compressor work.", PostDatetime: "2026-11-27T10:00:00", NoticeEffDatetime: "2026-11-27T10:00:00",
      NoticeEndDatetime: null, ActionURL: "/WWMPA1IPWS/NoticePosting?NoticeId=7&TspNo=401",
    }];
    return Response.json({ Data, Total: Data.length });
  });
  const result = await scrapeBoard("AB");
  assert.deepEqual(result.errors, []);
  assert.equal(urls.length, 2);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].sourceUrl, "");
  assert.ok(urls.every((url) => url.endsWith("GetNoticePostings?tspno=401")));
});

test("reads Double E notices with the anonymous Trellis session cookie", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (url.endsWith("/home/infopost/doublee")) return new Response("<html></html>", { headers: { "Set-Cookie": "JSESSIONID=abc; Path=/; Secure; HttpOnly" } });
    assert.match(url, /getNotifications\.do\?listOnly=true$/);
    assert.equal(new Headers(options?.headers).get("Cookie"), "JSESSIONID=abc");
    assert.equal((options?.body as URLSearchParams).get("tspId"), "2");
    return Response.json({ dataList: [{ id: "334", category: "Non-Critical", typeDesc: "TSP Capacity Offering", subject: "Open season", startDate: "2026-07-31 14:00:00.0", content: "Bid period extended." }] });
  });
  const result = await scrapeBoard("DE");
  assert.deepEqual(result.errors, []);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].postedAt, "2026-07-31T19:00:00.000Z");
  assert.equal(result.notices[0].body, "Bid period extended.");
});
