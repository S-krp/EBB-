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
