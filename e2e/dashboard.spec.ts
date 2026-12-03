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

test("dashboard explains over-limit searches without sending them", async ({ page }) => {
  const queries: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/feed") queries.push(url.searchParams.get("q") ?? "");
  });
  await page.goto("/");
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search notices" });
  await expect(search).toHaveAttribute("maxlength", "200");
  const overLimit = Array.from({ length: 17 }, (_, index) => `word${index}`).join(" ");
  await search.fill(overLimit);
  await expect(search).toHaveAccessibleDescription("Search must contain 16 words or fewer.");
  await expect(search).toHaveValue(overLimit);
  await search.fill("Station 9");
  await expect(page.getByRole("button", { name: "Planned maintenance at Station 9" })).toBeVisible();
  expect(queries).toEqual(["", "Station 9"]);
});
