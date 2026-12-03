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
