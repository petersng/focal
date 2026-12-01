import { expect, test } from "@playwright/test";

test("log in, classify a PR, vote and see the vote after reload", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("banner").getByText("alice")).toBeVisible();
  await page.getByRole("link", { name: "Refund large payouts" }).click();
  await expect(page.getByRole("heading", { name: "Tier 1" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("src/pay.ts:1-4")).toBeVisible();
  await page.getByRole("button", { name: /Wrong tier/ }).click();
  await page.getByLabel("Tier 2").check();
  await page.getByPlaceholder("Note (optional)").fill("Only a guard clause");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: /Wrong tier/ })).toHaveText(/1/);
  await page.reload();
  await expect(page.getByRole("button", { name: /Wrong tier/ })).toHaveAttribute("aria-pressed", "true");
});
