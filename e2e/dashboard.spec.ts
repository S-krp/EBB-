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

test("dashboard and notice drawer can move between SQL pages", async ({ page }) => {
  const secondPage = Promise.withResolvers<void>();
  await page.route("**/api/feed?limit=25&offset=25", async (route) => {
    await secondPage.promise;
    await route.continue();
  });
  await page.goto("/");
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();
  const last = page.getByRole("button", { name: "Pipeline update 24", exact: true });
  await expect(last).toBeHidden();
  const next = page.getByRole("button", { name: "Next", exact: true });
  await next.focus();
  await next.press("Enter");
  try {
    await expect(page.getByText("Loading the notice feed…")).toBeVisible();
    await expect(next).toBeDisabled();
    await expect(next).toBeFocused();
  } finally {
    secondPage.resolve();
  }
  await expect(page.getByText("26–26 of 26 notices")).toBeVisible();
  await expect(next).toBeFocused();
  await last.click();
  await page.getByRole("button", { name: "Previous notice" }).click();
  const prior = page.getByRole("dialog", { name: "Pipeline update 23" });
  await expect(prior).toBeVisible();
  await prior.getByRole("button", { name: "Close notice" }).click();
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();
});

test("dashboard keeps refreshing while explaining over-limit searches", async ({ page }) => {
  const queries: string[] = [];
  let swept = false;
  await page.route("**/api/sweep", async (route) => {
    swept = true;
    await route.fulfill({ json: { status: [] } });
  });
  await page.route("**/api/feed?*", async (route) => {
    if (!swept) return route.continue();
    const data = await (await route.fetch()).json();
    data.status[0].error = "Updated board status after sweep";
    await route.fulfill({ json: data, headers: { etag: '"after-sweep"' } });
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/feed") queries.push(url.searchParams.get("q") ?? "");
  });
  await page.goto("/");
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search notices" });
  await search.fill("Station 9");
  await expect(page.getByText("1–1 of 1 notices")).toBeVisible();
  const overLimit = Array.from({ length: 17 }, (_, index) => `word${index}`).join(" ");
  await search.fill(overLimit);
  await expect(search).toHaveAccessibleDescription("Search must contain 16 words or fewer. Showing notices without the text search.");
  await expect(search).toHaveValue(overLimit);
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();

  const longSearch = "a".repeat(201);
  await search.selectText();
  await page.keyboard.insertText(longSearch);
  await expect(search).toHaveValue(longSearch);
  await expect(search).toHaveAccessibleDescription("Search must be 200 characters or fewer. Showing notices without the text search.");
  page.once("dialog", (dialog) => dialog.accept("test-sweep-token"));
  await page.getByRole("button", { name: "Run sweep" }).click();
  await page.getByText("Latest sweep error").click();
  await expect(page.getByText("Updated board status after sweep")).toBeVisible();
  expect(queries).toEqual(["", "Station 9", "", ""]);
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
