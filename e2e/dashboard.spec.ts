import { expect, test } from "@playwright/test";

test("dashboard lists seeded notices, filters them and opens a notice", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Pipeline Notice Dashboard" })).toBeVisible();

  const flowOrder = page.getByRole("button", { name: "Operational Flow Order for the Permian area" });
  const maintenance = page.getByRole("button", { name: "Planned maintenance at Station 9" });
  await expect(flowOrder).toBeVisible();
  await expect(maintenance).toBeVisible();

  await page.getByRole("searchbox", { name: "Search notices" }).fill("Station 9");
  await expect(flowOrder).toBeHidden();
  await expect(maintenance).toBeVisible();

  await maintenance.click();
  const drawer = page.getByRole("dialog", { name: "Planned maintenance at Station 9" });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("compressor maintenance will reduce capacity");
  await drawer.getByRole("button", { name: "Close notice" }).click();
  await expect(drawer).toBeHidden();
});

test("manual sweep requests a token, forgets rejected tokens and reuses accepted ones", async ({ page }) => {
  const sent: (string | null)[] = [];
  await page.route("**/api/sweep", async (route) => {
    const authorization = await route.request().headerValue("authorization");
    sent.push(authorization);
    if (authorization === "Bearer accepted-token") {
      await route.fulfill({ json: { status: [] } });
    } else {
      await route.fulfill({ status: 401, json: { error: "Invalid manual sweep token." } });
    }
  });
  await page.goto("/");
  const sweep = page.getByRole("button", { name: "Run sweep" });
  page.once("dialog", (dialog) => dialog.accept("rejected-token"));
  await sweep.click();
  await expect(page.getByText("Invalid manual sweep token.")).toBeVisible();

  page.once("dialog", (dialog) => dialog.accept("accepted-token"));
  await sweep.click();
  await expect(page.getByText("Sweep completed.", { exact: true })).toBeVisible();

  await page.reload();
  await sweep.click();
  await expect(page.getByText("Sweep completed.", { exact: true })).toBeVisible();
  expect(sent).toEqual(["Bearer rejected-token", "Bearer accepted-token", "Bearer accepted-token"]);
});

test("manual sweep prompts again after a malformed token prevents the request", async ({ page }) => {
  const sent: (string | null)[] = [];
  await page.route("**/api/sweep", async (route) => {
    sent.push(await route.request().headerValue("authorization"));
    await route.fulfill({ json: { status: [] } });
  });
  await page.goto("/");
  const sweep = page.getByRole("button", { name: "Run sweep" });
  page.once("dialog", (dialog) => dialog.accept("“bad-token”"));
  await sweep.click();
  await expect(page.getByText("Could not send the manual sweep request. Check the token and try again.")).toBeVisible();
  expect(sent).toEqual([]);

  page.once("dialog", (dialog) => dialog.accept("corrected-token"));
  await sweep.click();
  await expect(page.getByText("Sweep completed.", { exact: true })).toBeVisible();
  expect(sent).toEqual(["Bearer corrected-token"]);
});

test("polls only while visible and refreshes status immediately after a manual sweep", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", {
      get: () => document.documentElement?.dataset.testVisibility ?? "visible",
    });
  });
  const requests: string[] = [];
  const noticeRequests: string[] = [];
  await page.route("**/api/status**", async (route) => {
    const query = new URL(route.request().url()).search;
    requests.push(query);
    await route.fulfill({
      json: { status: [], nextSweep: "2027-03-14T23:00:00.000Z", noticesRevision: query ? "r2" : "r1" },
    });
  });
  await page.route("**/api/feed?view=notices", async (route) => {
    const noticesRevision = requests.at(-1) ? "r2" : "r1";
    noticeRequests.push(noticesRevision);
    await route.fulfill({ json: { notices: [], noticesRevision } });
  });
  await page.route("**/api/sweep", (route) => route.fulfill({ json: { status: [] } }));
  await page.goto("/");
  await expect.poll(() => noticeRequests).toEqual(["r1"]);

  await page.clock.fastForward(60_000);
  expect(requests).toEqual([""]);
  await page.clock.fastForward(240_000);
  await expect.poll(() => requests).toEqual(["", ""]);

  async function setVisibility(visibility: string) {
    await page.evaluate((state) => {
      document.documentElement.dataset.testVisibility = state;
      document.dispatchEvent(new Event("visibilitychange"));
    }, visibility);
  }
  await setVisibility("hidden");
  await page.clock.fastForward(15 * 60_000);
  expect(requests).toEqual(["", ""]);

  await setVisibility("visible");
  await expect.poll(() => requests).toEqual(["", "", ""]);
  expect(noticeRequests).toEqual(["r1"]);

  page.once("dialog", (dialog) => dialog.accept("accepted-token"));
  const sweep = page.getByRole("button", { name: "Run sweep" });
  await sweep.click();
  await expect(sweep).toBeEnabled();
  expect(requests).toEqual(["", "", "", "?fresh=1"]);
  expect(noticeRequests).toEqual(["r1", "r2"]);
});
