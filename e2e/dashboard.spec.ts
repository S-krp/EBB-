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
  await page.goto("/");
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();
  const last = page.getByRole("button", { name: "Pipeline update 24", exact: true });
  await expect(last).toBeHidden();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText("26–26 of 26 notices")).toBeVisible();
  await last.click();
  await page.getByRole("button", { name: "Previous notice" }).click();
  const prior = page.getByRole("dialog", { name: "Pipeline update 23" });
  await expect(prior).toBeVisible();
  await prior.getByRole("button", { name: "Close notice" }).click();
  await expect(page.getByText("1–25 of 26 notices")).toBeVisible();
});
